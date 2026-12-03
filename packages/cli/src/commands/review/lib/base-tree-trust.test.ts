/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The trust store is the whole of the fence — the in-tree markers are gone —
// so if the record could be forged from the mount, adopted across runs, or
// rotated away by a metadata touch, every base-tree test that exercises the
// fence would still pass while the property they exist for is gone.
//
// The lease fixtures are written by the REAL `createReviewWorktreeLease`
// rather than by hand. The identity these two modules agree on is the thing
// under test, and a hand-written lease pins this module against a fiction of
// the other one — which is exactly how the mtime-based identity survived: the
// hand-built fixture used an integer millisecond, and the sub-millisecond
// drift that broke the real thing could not occur in it.
//
// 日本語
// 信頼ストア（trust store）がフェンスのすべてである（ツリー内の目印ファイルは廃止された）。そのため記録を
// マウントから偽造できたり、実行をまたいで採用できたり、メタデータの更新（touch）で入れ替えられたりすると、
// フェンスを使う base-tree のテストがすべて通ったまま、そのテストが守るべき性質だけが失われる。
//
// リースのフィクスチャは手書きではなく「本物の」`createReviewWorktreeLease` で書く。テスト対象は
// この 2 つのモジュールが合意する識別情報そのものであり、手書きのリースは一方のモジュールを他方の
// 想像上の姿に対して固定してしまう。mtime ベースの識別情報が生き残ったのはまさにそのためで、手作りの
// フィクスチャは整数ミリ秒を使っていたため、本物を壊したミリ秒未満のずれが起こり得なかった。
//
// 【補足】このファイルの役割: base-tree-trust.ts（ベースツリー再利用フェンスの信頼状態を、サンドボックスの
// 読み書きマウントの外側に永続化するモジュール）のユニットテスト。実際の一時ディレクトリ（mkdtemp）に
// リポジトリ風の構成を作り、本物のリース作成関数（packages/cli/src/services/review-worktree-lease.ts）と
// 組み合わせて次を検証する:
//   1. 信頼ファイルの置き場所（baseTreeTrustPath）がマウント外・最外側のリポジトリ配下であること
//   2. 実行の識別情報（runIdentity）がリースだけから読まれ、計画ファイルやマウント内の値に頼らないこと
//   3. establishTrust の created / adopted / rotated / healed の各分岐と、ベース SHA の固定・衝突検出
//   4. recordBuiltTree / builtTreeRecord / dropBuiltTree によるツリーごとの記録の置き換え・削除・境界の保護
// 呼び出し元の本体は packages/cli/src/commands/review/base-tree.ts。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  baseTreeTrustPath,
  builtTreeRecord,
  dropBuiltTree,
  establishTrust,
  recordBuiltTree,
  runIdentity,
} from './base-tree-trust.js';
import {
  createReviewWorktreeLease,
  reviewLeasePath,
  recordReviewWorktreeLeaseMergeBase,
} from '../../../services/review-worktree-lease.js';

// Set from exactly the cases that need it: `readFileSync` throws the errno the
// predicate returns for a path — a trust file this process cannot read. Mode
// bits cannot stage that here, because the suite runs as root in the CI image.
// 必要なテストケースだけが設定する。`readFileSync` は、この述語があるパスについて返す errno を投げる
// （このプロセスが読めない信頼ファイルを再現する）。CI のイメージではスイートが root で動くので、
// パーミッションのビットではこの状況を作れない。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る（vi.mock はファイル先頭へ巻き上げられるため、
// 通常の変数はファクトリ実行時にまだ初期化されていない）。`as ((path) => ...) | null` は型注釈のための型アサーション。
const fsFaults = vi.hoisted(() => ({
  readFails: null as ((path: string) => string | null) | null,
}));

// 【補足】node:fs モジュールを部分的に差し替える。importOriginal で本物を取得し、readFileSync だけを
// 「fsFaults.readFails が errno を返したパスでは例外を投げる」版に包む。他の関数は本物のまま使う。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      const code = fsFaults.readFails?.(String(args[0])) ?? null;
      if (code !== null) {
        throw Object.assign(
          new Error(`${code}: stubbed read failure, open '${String(args[0])}'`),
          { code },
        );
      }
      return actual.readFileSync(...args);
    }) as typeof actual.readFileSync,
  };
});

// 【補足】テスト全体で共有する一時ディレクトリの構成:
//   home     … QWEN_HOME（グローバルな信頼済み状態ルート）を差し向ける一時ディレクトリ
//   repo     … レビュー対象リポジトリに見立てた一時ディレクトリ
//   worktree … `<repo>/.qwen/tmp/review-pr-1`（本番と同じレビュー用ワークツリーの位置）
//   plan     … `<repo>/.qwen/tmp/` 内の計画ファイル（本番どおりマウントの内側に置く）
describe('base-tree trust store', () => {
  let repo: string;
  let home: string;
  let worktree: string;
  let plan: string;
  const SHA_A = 'a'.repeat(40);
  const SHA_B = 'b'.repeat(40);

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'qwen-base-tree-home-'));
    vi.stubEnv('QWEN_HOME', home);
    repo = mkdtempSync(join(tmpdir(), 'qwen-base-tree-trust-'));
    worktree = join(repo, '.qwen', 'tmp', 'review-pr-1');
    mkdirSync(worktree, { recursive: true });
    // Production geometry: the plan lives INSIDE the mounted tmp dir.
    // 本番と同じ配置: 計画ファイルはマウントされる tmp ディレクトリの「内側」にある。
    plan = join(repo, '.qwen', 'tmp', 'qwen-review-pr-1-fetch.json');
    writeFileSync(plan, '{}');
  });

  // 【補足】各テスト後に環境変数のスタブを戻し、一時ディレクトリを削除して、テスト間の状態の持ち越しを防ぐ。
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  /**
   * The lease fetch-pr holds for the whole review — outside the mount,
   * written by the REAL acquisition so the identity under test is the one
   * production mints.
   *
   * 日本語
   * fetch-pr がレビューの間ずっと保持するリース。マウントの外側に置かれ、テスト対象の識別情報が本番で
   * 作られるものと同じになるよう、「本物の」取得処理で書く。
   */
  const acquireLease = (promptId = 'p', target = 'pr-1'): void => {
    createReviewWorktreeLease({
      sessionId: 's',
      promptId,
      target,
      repositoryRoot: repo,
      worktreePath: join(repo, '.qwen', 'tmp', `review-${target}`),
      branch: `qwen-review/${target}`,
    });
  };
  // 【補足】リースファイルのパスと、その中の identity フィールド（実行の識別情報となる数値）を読むヘルパー。
  const leaseFileFor = (target = 'pr-1'): string =>
    reviewLeasePath(repo, target);
  const leaseIdentity = (target = 'pr-1'): number =>
    JSON.parse(readFileSync(leaseFileFor(target), 'utf8')).identity as number;

  it('keys the trust file under the OUTERMOST repository in the nested geometry', () => {
    // A review launched from inside another review's worktree: the inner
    // review's own `.qwen` sits inside the OUTER review's read-write mount,
    // and a trust file there is the outer reviewed code's to read and
    // forge. The root is the outermost enclosing repository's — the same
    // path the lease module re-roots to — derived lexically, so no planted
    // pointer or link gets a say.
    //
    // 日本語
    // 別のレビューのワークツリーの中から起動したレビュー。内側のレビュー自身の `.qwen` は「外側」のレビューの
    // 読み書きマウントの中にあり、そこの信頼ファイルは外側のレビュー対象コードが読んで偽造できる。ルートは
    // 最も外側の包含リポジトリのもの（リースのモジュールが付け替える先と同じパス）で、字句的に導くので、
    // 仕込まれたポインターやリンクは影響しない。
    const innerWt = join(
      repo,
      '.qwen',
      'tmp',
      'review-pr-9',
      '.qwen',
      'tmp',
      'review-pr-1',
    );
    mkdirSync(innerWt, { recursive: true });
    const p = baseTreeTrustPath(innerWt, plan);
    expect(p.startsWith(dirname(reviewLeasePath(repo, 'pr-1')) + sep)).toBe(
      true,
    );
    // Against the mounted directory itself, not a bare `tmp` segment: the
    // fixture repository is created under `tmpdir()`, which on Linux IS
    // `/tmp`, so a segment test rejects the whole fixture. The `+ sep` keeps
    // a sibling named `.qwen/tmp-foo` from satisfying `startsWith`.
    // 素の `tmp` という区間ではなく、マウントされたディレクトリそのものと比較する。フィクスチャのリポジトリは
    // `tmpdir()` の下に作られ、Linux ではそれが `/tmp` なので、区間で判定するとフィクスチャ全体が拒否される。
    // `+ sep` は、`.qwen/tmp-foo` という名前の兄弟が `startsWith` を満たすのを防ぐ。
    expect(p.startsWith(join(repo, '.qwen', 'tmp') + sep)).toBe(false);
  });

  // 【補足】信頼ファイルはリースと同じディレクトリ（マウントの外）に、計画ファイルのパスごとに 1 つ置かれ、
  // 計画ファイルのタイムスタンプを変えても同じパスになることを検証する。
  it('lives beside the leases — outside the mounted tmp dir — one file per plan', () => {
    const p = baseTreeTrustPath(worktree, plan);
    expect(p.startsWith(dirname(reviewLeasePath(repo, 'pr-1')) + sep)).toBe(
      true,
    );
    expect(p.startsWith(join(repo, '.qwen', 'tmp') + sep)).toBe(false);
    // The name is the plan's PATH, never its stamps: a re-captured plan
    // rotates the file's CONTENT in place, so there is no earlier run's
    // sibling file left for a pinned timestamp to land on.
    // 名前は計画ファイルの「パス」から作り、タイムスタンプは使わない。計画を取り直すとファイルの「内容」が
    // その場で入れ替わるので、固定したタイムスタンプが着地できる以前の実行の兄弟ファイルは残っていない。
    expect(baseTreeTrustPath(worktree, plan)).toBe(p);
    const later = new Date(Date.now() + 60_000);
    utimesSync(plan, later, later);
    expect(baseTreeTrustPath(worktree, plan)).toBe(p);
  });

  it('refuses a worktree outside the <root>/.qwen/tmp/<name> geometry', () => {
    // A hand-passed `--worktree /tmp/wt` walks two directories up from it and
    // would otherwise key the trust file THERE — outside the repository,
    // where nothing ever sweeps it. The refusal names the geometry it
    // wanted, so an operator who passed a hand-built path is told what is
    // wrong with it.
    //
    // (The pair of `existsSync` assertions that used to sit here could not
    // fail: `baseTreeTrustPath` performs no filesystem writes at all, so
    // "creates nothing for it" held for every possible implementation.)
    //
    // 日本語
    // 手で `--worktree /tmp/wt` を渡すと 2 階層上をたどり、そうでなければ信頼ファイルを「そこ」、つまり
    // 何も掃除しないリポジトリの外に置いてしまう。拒否のメッセージは期待した配置を示すので、手作りのパスを
    // 渡した操作者は何が誤っているか分かる。
    //
    // （以前ここにあった `existsSync` の 2 つのアサーションは失敗し得なかった。`baseTreeTrustPath` は
    // ファイルシステムに一切書き込まないので、「何も作らない」はどんな実装でも成り立っていた。）
    const orphan = join(repo, 'wt');
    mkdirSync(orphan, { recursive: true });
    expect(() => baseTreeTrustPath(orphan, plan)).toThrow(
      /not shaped like <root>\/\.qwen\/tmp\/<name>/,
    );
  });

  it('reads the identity the lease module MINTED, where it re-rooted it (nested geometry)', () => {
    // The run identity is the lease's `identity` FIELD, and these two modules
    // agree only if they also agree on WHERE the lease lives: `leaseDirectory`
    // re-roots to the outermost enclosing repository, and `runIdentity` must
    // read exactly there. Driven through the real writer, so the value
    // compared is the one production mints rather than a fixture's guess.
    //
    // 日本語
    // 実行の識別情報はリースの `identity`「フィールド」であり、2 つのモジュールが合意できるのはリースの
    // 「場所」についても合意している場合だけである。`leaseDirectory` は最外側の包含リポジトリへ付け替えるので、
    // `runIdentity` はまさにそこを読まなければならない。本物の書き込み処理を通すので、比較する値は
    // フィクスチャの推測ではなく本番で作られるものになる。
    const innerRepo = join(repo, '.qwen', 'tmp', 'review-pr-9');
    const innerWt = join(innerRepo, '.qwen', 'tmp', 'review-pr-1');
    mkdirSync(innerWt, { recursive: true });
    createReviewWorktreeLease({
      sessionId: 's',
      promptId: 'p',
      target: 'pr-1',
      repositoryRoot: innerRepo,
      worktreePath: innerWt,
      branch: 'qwen-review/pr-1',
    });
    // The re-root: written beside the OUTERMOST repository's leases, not the
    // inner one's — the control that makes the read below meaningful.
    // 付け替えの確認: 内側ではなく「最外側」のリポジトリのリースの隣に書かれる。下の読み取りを意味あるものにする対照である。
    expect(existsSync(leaseFileFor())).toBe(true);
    expect(
      existsSync(
        join(
          innerRepo,
          '.qwen',
          'review-leases',
          'qwen-review-lease-pr-1.json',
        ),
      ),
    ).toBe(false);
    expect(runIdentity(innerWt).identity).toBe(leaseIdentity());
  });

  it('refuses — never falls back to the mount — when no lease names this worktree', () => {
    // The earlier cut degraded to the PLAN's own mtime on any miss, which put
    // the identity back inside the directory the sandbox mounts read-write:
    // one `utimes` of the plan rotated the run's trust state and swept a tree
    // a sibling was mid-A/B in. It also let two callers of ONE trust file hold
    // two different identities and rotate each other's records away. A caller
    // that cannot produce a host-side identity gets an error.
    //
    // 日本語
    // 以前の実装は見つからない場合に「計画ファイル」自身の mtime に退化しており、識別情報をサンドボックスが
    // 読み書き可能でマウントするディレクトリの中に戻してしまっていた。計画ファイルに `utimes` を 1 回行うだけで
    // 実行の信頼状態が入れ替わり、兄弟のシャードが A/B の途中だったツリーが掃除された。また 1 つの信頼ファイルを
    // 使う 2 つの呼び出し側が異なる識別情報を持ち、互いの記録を入れ替えて消すことも許していた。
    // ホスト側の識別情報を得られない呼び出し側にはエラーを返す。
    expect(() => runIdentity(worktree)).toThrow(/could not be read/);

    // A lease for a DIFFERENT target is not this run's either.
    // 「別の」ターゲットのリースも、この実行のものではない。
    acquireLease('p', 'pr-2');
    expect(() => runIdentity(worktree)).toThrow(/could not be read/);

    // Nor is one that names another worktree.
    // 別のワークツリーを指すリースも同様。
    createReviewWorktreeLease({
      sessionId: 's',
      promptId: 'p',
      target: 'pr-1',
      repositoryRoot: repo,
      worktreePath: join(repo, '.qwen', 'tmp', 'review-pr-1-elsewhere'),
      branch: 'qwen-review/pr-1',
    });
    expect(() => runIdentity(worktree)).toThrow(/does not name/);
  });

  // 【補足】廃止された旧ワークスペース内のリース置き場（`<repo>/.qwen/review-leases`）に仕込まれた識別情報は、
  // マウント内にあるので偽造可能であり、決して読んではならないことを検証する。
  it('never reads a planted identity from the retired workspace directory', () => {
    const retired = join(
      repo,
      '.qwen',
      'review-leases',
      'qwen-review-lease-pr-1.json',
    );
    mkdirSync(dirname(retired), { recursive: true });
    writeFileSync(
      retired,
      JSON.stringify({
        sessionId: 's',
        promptId: 'p',
        target: 'pr-1',
        repositoryRoot: repo,
        worktreePath: worktree,
        branch: 'qwen-review/pr-1',
        identity: 1,
        mergeBaseSha: SHA_A,
      }),
    );

    expect(() => runIdentity(worktree)).toThrow(/could not be read/);
  });

  it('refuses a lease from an older build that carries no identity', () => {
    // The field is optional in the type because a lease written before it
    // existed has none. Substituting a mount-derived value there is the very
    // thing the refusal exists to prevent, so the answer is an error and the
    // next capture rewrites the lease with one.
    //
    // 日本語
    // このフィールドが型の上で省略可能なのは、導入前に書かれたリースには存在しないため。そこにマウント由来の
    // 値を代わりに使うことこそ、この拒否が防ぐべきものなので、答えはエラーとし、次回の取得時に識別情報付きで
    // リースを書き直させる。
    mkdirSync(dirname(reviewLeasePath(repo, 'pr-1')), { recursive: true });
    writeFileSync(
      leaseFileFor(),
      JSON.stringify({
        sessionId: 's',
        promptId: 'p',
        target: 'pr-1',
        repositoryRoot: repo,
        worktreePath: worktree,
        branch: 'qwen-review/pr-1',
      }),
    );
    expect(() => runIdentity(worktree)).toThrow(/carries no run identity/);
  });

  it('refuses a worktree whose name is not a review worktree', () => {
    // `trustRootFor`'s nested branch returns a path for any spelling that
    // carries the marker, so the geometry check there does not cover a
    // scratch tree sitting beside the review worktree. This does: no lease
    // names it, and an identity minted from anywhere else is a shared key.
    //
    // 日本語
    // `trustRootFor` の入れ子用の分岐は印を含むどんな綴りにもパスを返すので、そこでの配置チェックでは
    // レビュー用ワークツリーの隣にある作業用ツリーを防げない。こちらで防ぐ: どのリースもそれを指しておらず、
    // 他の場所から作った識別情報は共有の鍵になってしまう。
    const scratch = join(repo, '.qwen', 'tmp', 'scratch-x');
    mkdirSync(scratch, { recursive: true });
    acquireLease();
    expect(() => runIdentity(scratch)).toThrow(/not a review worktree/);
  });

  it('establishes once per run identity and hands every later asker the same state', () => {
    // The `wx`-then-adopt shape: two shards asking together agree on one
    // file, one pin, one generation.
    // `wx`（排他的作成）してから採用する形。同時に問い合わせた 2 つのシャードは、1 つのファイル・1 つの固定値・1 つの世代で合意する。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    const first = establishTrust(p, identity, SHA_A);
    expect(first.established).toBe('created');
    const second = establishTrust(p, identity, SHA_A);
    expect(second.established).toBe('adopted');
    expect(second.nonce).toBe(first.nonce);
    expect(second.conflict).toBe(false);
  });

  it('pins the base the run first established with', () => {
    // The plan lives inside the mount, so a mid-run rewrite of mergeBaseSha
    // is how the reviewed code would choose the base every later A/B
    // certifies. The pin answers conflict; it never silently re-pins.
    // 計画ファイルはマウントの中にあるので、実行の途中で mergeBaseSha を書き換えることは、レビュー対象のコードが
    // 以後の A/B が認定するベースを選ぶ手段になる。固定は衝突（conflict）として答え、黙って固定し直すことはない。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    establishTrust(p, identity, SHA_A);
    const moved = establishTrust(p, identity, SHA_B);
    expect(moved.established).toBe('adopted');
    expect(moved.conflict).toBe(true);
    expect(JSON.parse(readFileSync(p, 'utf8')).baseSha).toBe(SHA_A);
  });

  it('carries the merge base the capture recorded HOST-SIDE, and rotates when it moves', () => {
    // The pin alone cannot cover the window before the run's first ask: the
    // containerized build/test phase holds the plan read-write and runs
    // BEFORE any base-tree ask exists, so the first reading it authenticates
    // is already the mount's choice. The capture records what it resolved
    // beside the lease, and a MOVED merge base mints a new identity — the
    // rotation a genuine rebase is entitled to, which the mtime-frozen
    // identity could not produce.
    //
    // 日本語
    // 固定だけでは、実行の最初の問い合わせより前の時間帯を守れない。コンテナ化されたビルド／テストの段階は
    // 計画ファイルを読み書き可能で保持し、base-tree の問い合わせが存在する「前」に実行されるので、最初に
    // 認証する読み取りの時点で既にマウント側が選んだ値になっている。そこで取得処理は解決した値をリースの隣に
    // 記録し、マージベースが「動いた」ら新しい識別情報を作る。本当のリベースが受けるべき入れ替えであり、
    // mtime で凍結された識別情報では起こせなかったものである。
    acquireLease();
    expect(runIdentity(worktree).mergeBaseSha).toBeUndefined();

    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', SHA_A);
    const first = runIdentity(worktree);
    expect(first.mergeBaseSha).toBe(SHA_A);
    expect(first.mergeBaseStale).toBe(false);
    // Recording the base this capture resolved does NOT rotate: there was
    // nothing to disagree with, and rotating here would drop a standing
    // tree on the ordinary path.
    // この取得処理が解決したベースを記録しても入れ替えは起こらない。食い違う相手がなく、ここで入れ替えると
    // 通常の経路で既存のツリーを捨ててしまうため。
    expect(first.identity).toBe(leaseIdentity());

    // A same-session re-capture at the SAME base leaves the identity alone,
    // so the standing base tree is still reused.
    // 同じセッションで「同じ」ベースに対して取り直しても識別情報は変わらないので、既存のベースツリーは引き続き再利用される。
    acquireLease('prompt-b');
    // ...and between that refresh and the capture's own record there is NO
    // anchor. The refresh keeps the previous capture's merge base only as
    // `priorMergeBaseSha`, which the read site never treats as one — so a
    // capture whose own record write fails refuses, rather than inheriting
    // the last round's base as its own (R4-7).
    // ……そしてその更新と取得処理自身の記録の間には、拠り所が「ない」。更新は前回の取得のマージベースを
    // `priorMergeBaseSha` としてのみ保持し、読み取り側はそれを拠り所として扱わない。そのため自身の記録の
    // 書き込みに失敗した取得は、前ラウンドのベースを自分のものとして引き継ぐのではなく拒否する（R4-7）。
    expect(runIdentity(worktree).mergeBaseSha).toBeUndefined();
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', SHA_A);
    expect(runIdentity(worktree).identity).toBe(first.identity);

    // A re-capture at a MOVED base rotates.
    // 「動いた」ベースでの取り直しは入れ替えを起こす。
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', SHA_B);
    const moved = runIdentity(worktree);
    expect(moved.mergeBaseSha).toBe(SHA_B);
    expect(moved.identity).not.toBe(first.identity);

    // The capture's staleness ruling is read from the same host-side record,
    // never from the plan (R5-7).
    // 取得処理の陳腐化（stale）の判定も、計画ファイルからではなく同じホスト側の記録から読む（R5-7）。
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', SHA_B, undefined, {
      stale: true,
    });
    expect(runIdentity(worktree).mergeBaseStale).toBe(true);
  });

  it('takes the plan entirely out of the identity — no touch of any kind rotates', () => {
    // Every stamp on the plan is the reviewed code's to set: it lives in the
    // directory the sandbox mounts read-write. The earlier identity read the
    // plan's mtime whenever the lease was missing, so a `utimes` was the
    // whole attack. Backdate, forward-date and rewrite the content: the run
    // is the lease's, and none of it moves.
    //
    // 日本語
    // 計画ファイルのタイムスタンプはすべてレビュー対象のコードが設定できる（サンドボックスが読み書き可能で
    // マウントするディレクトリにあるため）。以前の識別情報はリースがないときに計画ファイルの mtime を読んでいたので、
    // `utimes` だけで攻撃が成立した。過去・未来の日時に変え、内容も書き換えても、実行はリースに属するので何も動かない。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    const first = establishTrust(p, identity, SHA_A);
    const tree = `${worktree}-base`;
    recordBuiltTree(p, identity, tree, {
      baseSha: SHA_A,
      state: 'ok',
      untracked: {},
    });

    for (const at of [
      new Date(Date.now() - 3_600_000),
      new Date(Date.now() + 86_400_000),
    ]) {
      writeFileSync(plan, '{"rewritten":true}');
      utimesSync(plan, at, at);
      const again = establishTrust(p, runIdentity(worktree).identity, SHA_A);
      expect(again.established).toBe('adopted');
      expect(again.nonce).toBe(first.nonce);
    }
    expect(builtTreeRecord(p, tree)).not.toBeNull();
  });

  it('survives repeated same-session re-acquisitions without drifting the identity', () => {
    // The mtime carrier failed exactly here: `utimesSync` restores a
    // fractional mtime with a sub-millisecond floor, so the SECOND refresh of
    // a run drifted past the store's tolerance, rotated the run's state and
    // swept the base tree a sibling shard was mid-A/B in. One refresh could
    // not see it, which is why this loops.
    //
    // 日本語
    // mtime を運び手にした方式はまさにここで失敗した。`utimesSync` は小数の mtime をミリ秒未満で切り捨てて
    // 復元するので、実行の「2 回目」の更新でストアの許容誤差を超えてずれ、実行の状態が入れ替わり、兄弟のシャードが
    // A/B の途中だったベースツリーが掃除された。1 回の更新では見えないので、このテストはループで繰り返す。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    const first = establishTrust(p, identity, SHA_A);
    const tree = `${worktree}-base`;
    recordBuiltTree(p, identity, tree, {
      baseSha: SHA_A,
      state: 'ok',
      untracked: {},
    });
    for (let i = 0; i < 8; i++) {
      acquireLease(`prompt-${i}`);
      const state = establishTrust(p, runIdentity(worktree).identity, SHA_A);
      expect(state.established).toBe('adopted');
      expect(state.nonce).toBe(first.nonce);
    }
    expect(builtTreeRecord(p, tree)).not.toBeNull();
  });

  it('rotates — dropping the records — when the identity moves on', () => {
    // One file per plan path is what makes this safe: a later run cannot land
    // on an earlier run's sibling file (there is none); it only disagrees
    // with THIS file's minted identity, and rotation destroys rather than
    // adopts.
    //
    // 日本語
    // 計画ファイルのパスごとにファイルが 1 つであることが、これを安全にしている。後の実行は以前の実行の兄弟ファイル
    // に着地できず（存在しない）、「この」ファイルに記録された識別情報と食い違うだけであり、入れ替えは採用ではなく破棄を行う。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    const first = establishTrust(p, identity, SHA_A);
    const tree = `${worktree}-base`;
    recordBuiltTree(p, identity, tree, {
      baseSha: SHA_A,
      state: 'ok',
      untracked: {},
    });
    expect(builtTreeRecord(p, tree)).not.toBeNull();

    // The next capture resolves a moved merge base — a genuine rebase.
    // 次の取得処理が動いたマージベースを解決する。本当のリベースである。
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', SHA_A);
    recordReviewWorktreeLeaseMergeBase(repo, 'pr-1', SHA_B);
    const rotated = establishTrust(p, runIdentity(worktree).identity, SHA_B);
    expect(rotated.established).toBe('rotated');
    expect(rotated.nonce).not.toBe(first.nonce);
    // `conflict: false` is the half that makes the rotation USABLE: the arm
    // re-pins at the new base, so the caller proceeds. Reporting a conflict
    // here instead would decline the very rebase this path exists to let
    // through, and nothing pinned it.
    // `conflict: false` は入れ替えを「使える」ものにする側面である。この分岐は新しいベースで固定し直すので、
    // 呼び出し側は先に進める。ここで衝突を報告すると、この経路が通すために存在するリベースそのものを拒否して
    // しまうが、それを固定するテストがなかった。
    expect(rotated.conflict).toBe(false);
    expect(JSON.parse(readFileSync(p, 'utf8')).baseSha).toBe(SHA_B);
    expect(builtTreeRecord(p, tree)).toBeNull();
  });

  it("mints a fresh identity on the HEAL arm rather than adopting the standing file's", () => {
    // The heal arm rewrites a lease that did NOT parse, so the standing
    // file's owner, session and target were never verified. The mtime
    // carrier donated that file's timestamp to this run, which made an
    // unrelated earlier run's trust state ADOPTED instead of rotated. A
    // fresh mint rotates — the direction that loses a base tree rather than
    // trusting one.
    //
    // 日本語
    // 修復（heal）の分岐は解析できなかったリースを書き直すので、既存ファイルの所有者・セッション・ターゲットは
    // 検証されていない。mtime を運び手にした方式はそのファイルのタイムスタンプをこの実行に譲り渡し、無関係な
    // 以前の実行の信頼状態を入れ替えずに「採用」させていた。新たに作り直せば入れ替えが起こる。ベースツリーを
    // 信頼する方向ではなく、失う方向（安全側）である。
    acquireLease();
    const before = leaseIdentity();
    writeFileSync(leaseFileFor(), '{ this is not json');
    acquireLease('prompt-after-tear');
    expect(leaseIdentity()).not.toBe(before);
  });

  it('compares the identity EXACTLY — two mints one apart are two runs', () => {
    // The comparison carried a 1 ms tolerance while the identity was a
    // file's mtime, because `utimesSync` restores one a unit-in-the-last-
    // place off. The identity is a minted token now, and a tolerance over a
    // minted value is actively wrong: two captures whose tokens differ by
    // one would read as the SAME run and adopt each other's pinned base and
    // recorded trees.
    //
    // 日本語
    // 識別情報がファイルの mtime だった頃は、`utimesSync` が最下位桁で 1 単位ずれて復元するため、比較に 1 ms の
    // 許容誤差を持たせていた。今の識別情報は発行したトークンであり、発行値に許容誤差を持たせるのは明確に誤り。
    // トークンが 1 だけ異なる 2 つの取得が「同じ」実行と読まれ、互いの固定したベースと記録したツリーを採用してしまう。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    const first = establishTrust(p, identity, SHA_A);
    const tree = `${worktree}-base`;
    recordBuiltTree(p, identity, tree, {
      baseSha: SHA_A,
      state: 'ok',
      untracked: {},
    });

    const neighbour = establishTrust(p, identity + 1, SHA_A);
    expect(neighbour.established).toBe('rotated');
    expect(neighbour.nonce).not.toBe(first.nonce);
    expect(builtTreeRecord(p, tree)).toBeNull();
  });

  it('keeps a file whose nonce is missing — the nonce decides nothing', () => {
    // Nothing in production reads the nonce; it is a per-generation marker
    // for a human and for the tests. Treating a missing or empty one as a
    // torn file made its only live effect the destruction of the records of
    // a file whose identity and pin were both intact.
    //
    // 日本語
    // 本番で nonce を読む箇所はない。nonce は人間とテスト向けの世代ごとの目印である。欠けた・空の nonce を
    // 破損ファイルとして扱うと、その唯一の実際の効果は、識別情報も固定値も無傷のファイルの記録を破壊することになる。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    establishTrust(p, identity, SHA_A);
    const tree = `${worktree}-base`;
    recordBuiltTree(p, identity, tree, {
      baseSha: SHA_A,
      state: 'ok',
      untracked: { 'dist/cli.js': { size: 3, ctimeMs: 4 } },
    });

    const stored = JSON.parse(readFileSync(p, 'utf8'));
    delete stored.nonce;
    writeFileSync(p, `${JSON.stringify(stored)}\n`);

    const again = establishTrust(p, identity, SHA_A);
    expect(again.established).toBe('adopted'); // not healed, not rotated （修復でも入れ替えでもない）
    expect(again.nonce).toMatch(/^[0-9a-f]{32}$/); // one is supplied （nonce は補われる）
    expect(builtTreeRecord(p, tree)?.untracked).toEqual({
      'dist/cli.js': { size: 3, ctimeMs: 4 },
    });
  });

  it('never OPENS a non-regular file at either host-side path', () => {
    // `readFileSync` on a FIFO blocks inside `open(2)` with no timeout, so
    // no `catch` below it can ever run and the shard hangs with no output.
    // A directory at the name stands in for it here — same `isFile()` answer,
    // no `mkfifo` needed, and it is the shape these paths actually meet
    // (a wedge left by a crashed run).
    //
    // 日本語
    // FIFO に対する `readFileSync` は `open(2)` の中でタイムアウトなしにブロックするので、その下の `catch` は
    // 決して実行されず、シャードは何も出力せずに止まってしまう。ここではその代わりに同名のディレクトリを置く。
    // `isFile()` の答えは同じで `mkfifo` も不要であり、これらのパスが実際に遭遇する形（クラッシュした実行が残した詰まり）でもある。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    establishTrust(p, identity, SHA_A);

    rmSync(p, { force: true });
    mkdirSync(p, { recursive: true });
    // A file that cannot be read is no file — and the wedge is CLEARED, so
    // the run re-establishes rather than failing every later write with
    // EISDIR on the rename, which is what a directory at this name used to
    // do to every ask for the rest of the review. It lands as `healed`: the
    // `wx` create answers EEXIST for a directory, the read loop clears it
    // and then finds nothing, and a generation with no records is the honest
    // outcome.
    //
    // 日本語
    // 読めないファイルはファイルがないのと同じ。そして詰まりは「取り除かれる」ので、実行は以後のすべての書き込みを
    // rename 時の EISDIR で失敗させる（以前はこの名前のディレクトリがレビューの残りのすべての問い合わせにそうしていた）
    // のではなく、確立し直す。結果は `healed` になる: `wx` の作成はディレクトリに対して EEXIST を返し、読み取りの
    // ループがそれを取り除いてから何も見つけず、記録のない世代が正直な結果となる。
    const healed = establishTrust(p, identity, SHA_A);
    expect(healed.established).toBe('healed');
    expect(lstatSync(p).isFile()).toBe(true);

    // And the lease read refuses rather than opening.
    // リースの読み取りは、開かずに拒否する。
    rmSync(leaseFileFor(), { recursive: true, force: true });
    mkdirSync(leaseFileFor(), { recursive: true });
    expect(() => runIdentity(worktree)).toThrow(/not a regular file/);
    // ...and it does NOT delete it: the lease is the other module's state,
    // and its own acquisition clears its own wedge. Refusing is the
    // fail-closed half, which is this module's whole job here.
    // ……そしてそれを削除「しない」。リースは別のモジュールの状態であり、その詰まりはそのモジュール自身の取得処理が
    // 取り除く。拒否は安全側に倒れる（fail-closed）側面で、ここでこのモジュールが担う仕事のすべてである。
    expect(existsSync(leaseFileFor())).toBe(true);
    // The lease module's acquisition is what repairs it.
    // 修復するのはリースのモジュールの取得処理である。
    acquireLease('prompt-repair');
    expect(lstatSync(leaseFileFor()).isFile()).toBe(true);
    expect(runIdentity(worktree).identity).toBe(leaseIdentity());
  });

  it('flushes the create before the build, so a crash cannot leave 0 bytes (R3-1)', () => {
    // The `wx` create IS the mutual exclusion — two shards asking together
    // must agree on one file, and tmp-then-rename has no atomic test-and-set
    // — so durability is bought explicitly instead. Without the flush the
    // bytes sat in the page cache through a multi-minute build, and a host
    // reset left a 0-BYTE trust file; the next review of the same PR read it
    // as torn, HEALED it, and then spent that as "this run built the standing
    // tree" — false, about a rebuildable leftover, with the concurrent-shard
    // clobber as the prescribed cure.
    //
    // 日本語
    // `wx` の作成こそが相互排他である。同時に問い合わせた 2 つのシャードは 1 つのファイルで合意しなければならず、
    // 一時ファイルからの rename には不可分な test-and-set がない。そのため永続性は明示的に確保する。フラッシュが
    // なければ、数分かかるビルドの間バイト列はページキャッシュに留まり、ホストがリセットされると 0 バイトの信頼
    // ファイルが残った。同じ PR の次のレビューはそれを破損と読んで「修復」し、それを「この実行が既存のツリーを
    // ビルドした」と見なしていた。再ビルド可能な残骸について誤った判断であり、並行シャードによる上書きを処方された
    // 対策としていた。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    const state = establishTrust(p, identity, SHA_A);
    expect(state.established).toBe('created');

    // The file has CONTENT the moment the create returns — which is what
    // makes the next review read a different identity and ROTATE (dropping
    // the leftover), rather than heal and mis-attribute.
    // 作成が戻った時点でファイルには「内容」がある。だから次のレビューは異なる識別情報を読んで「入れ替え」
    // （残骸を破棄）を行い、修復して誤って帰属させることはない。
    expect(statSync(p).size).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(p, 'utf8')).identity).toBe(identity);

    const next = establishTrust(p, identity + 1, SHA_A);
    expect(next.established).toBe('rotated');
  });

  // 【補足】クラッシュした書き込み側が残した空ファイル（破損ファイル）を、実行を止めずに修復（healed）することを検証する。
  // 第 3 引数の 10_000 はこのテストのタイムアウト（ミリ秒）。読み取りの再試行ループに時間がかかる場合への余裕。
  it('heals a torn file a crashed writer left instead of wedging the run', () => {
    const p = baseTreeTrustPath(worktree, plan);
    acquireLease();
    const identity = runIdentity(worktree).identity;
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, ''); // open()ed, never written: the crash window （open() しただけで書き込んでいない: クラッシュの時間帯を再現）
    const state = establishTrust(p, identity, SHA_A);
    expect(state.established).toBe('healed');
    expect(state.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(readFileSync(p, 'utf8')).nonce).toBe(state.nonce);
  }, 10_000);

  it('refuses — never overwrites — a trust file it cannot READ (R3-1)', () => {
    // Twenty null reads do not make a file torn: `readTrust` answers null for
    // any read errno as well. Healing over an EACCES/EIO/ESTALE file
    // destroyed state whose provenance nobody established, and then called
    // it this run's own torn bookkeeping.
    //
    // 日本語
    // 20 回 null が読めても、ファイルが破損しているとは限らない。`readTrust` はどんな読み取りの errno に対しても
    // null を返すからである。EACCES/EIO/ESTALE のファイルを修復で上書きすると、誰も出所を確かめていない状態を
    // 破壊し、それをこの実行自身の破損した記録だと称してしまっていた。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    mkdirSync(join(p, '..'), { recursive: true });
    const standing = JSON.stringify({
      identity: identity + 1,
      baseSha: SHA_B,
      nonce: 'n',
      trees: {},
    });
    writeFileSync(p, standing);
    fsFaults.readFails = (path) => (path === p ? 'EACCES' : null);
    try {
      expect(() => establishTrust(p, identity, SHA_A)).toThrow(/EACCES/);
    } finally {
      fsFaults.readFails = null;
    }
    expect(readFileSync(p, 'utf8')).toBe(standing);
  }, 10_000);

  it('reports a PARSEABLE file of another shape as a rotation, not a heal (R3-1)', () => {
    // The fence spends `healed` as "this run's own bookkeeping tore", which
    // declines instead of rebuilding. A file that PARSES is some other
    // generation's — an older build's format, a hand edit — so replacing it
    // is a rotation, and a tree standing beside it is a leftover.
    //
    // 日本語
    // フェンスは `healed` を「この実行自身の記録が破損した」という意味で使い、再ビルドせずに辞退する。
    // 「解析できる」ファイルは別の世代のもの（古いビルドの形式や手作業の編集）なので、置き換えは入れ替えであり、
    // その隣にあるツリーは残骸である。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(
      p,
      JSON.stringify({ identity: 'an-older-format', trees: {} }),
    );
    const state = establishTrust(p, identity, SHA_A);
    expect(state.established).toBe('rotated');
    expect(JSON.parse(readFileSync(p, 'utf8')).identity).toBe(identity);
  }, 10_000);

  // 【補足】ビルド結果（ベース SHA・成否・未追跡ファイルの一覧）をツリーごとに記録し、ファイルの他の部分
  // （nonce や他のツリーの記録）を保ったままにすることを検証する。
  it('records what a build left, per tree, preserving the rest of the file', () => {
    const p = baseTreeTrustPath(worktree, plan);
    acquireLease();
    const identity = runIdentity(worktree).identity;
    const { nonce } = establishTrust(p, identity, SHA_A);
    const tree = `${worktree}-base`;
    expect(builtTreeRecord(p, tree)).toBeNull();

    const inventory = { 'dist/cli.js': { size: 10, ctimeMs: 1234 } };
    recordBuiltTree(p, identity, tree, {
      baseSha: SHA_A,
      state: 'ok',
      untracked: inventory,
    });
    expect(builtTreeRecord(p, tree)).toEqual({
      baseSha: SHA_A,
      state: 'ok',
      untracked: inventory,
    });
    expect(JSON.parse(readFileSync(p, 'utf8')).nonce).toBe(nonce);

    // A second record for another tree keeps the first, and a failed record
    // lands — the settled answer the fence re-serves without re-paying.
    // 別のツリーの 2 つ目の記録は 1 つ目を残し、失敗の記録も保存される。フェンスが再度支払わずに返す確定した答えである。
    recordBuiltTree(p, identity, `${tree}-2`, {
      baseSha: SHA_A,
      state: 'failed',
      untracked: {},
    });
    expect(builtTreeRecord(p, tree)?.state).toBe('ok');
    expect(builtTreeRecord(p, `${tree}-2`)?.state).toBe('failed');
  });

  it("REPLACES a tree's record rather than merging into it", () => {
    // The replace semantics are what lets a rebuild's record supersede the
    // previous generation's rather than leaving a union of two inventories —
    // a union would match neither tree and decline forever. Nothing pinned
    // it, so a merge would have passed every existing case.
    //
    // 日本語
    // 置き換えの意味論があるから、再ビルドの記録が前の世代の記録を置き換え、2 つの一覧の和集合が残らない。
    // 和集合はどちらのツリーとも一致せず、永遠に辞退し続けることになる。これを固定するテストがなく、
    // マージ（併合）する実装でも既存のすべてのケースを通ってしまっていた。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    establishTrust(p, identity, SHA_A);
    const tree = `${worktree}-base`;
    recordBuiltTree(p, identity, tree, {
      baseSha: SHA_A,
      state: 'ok',
      untracked: { 'gen1.js': { size: 1, ctimeMs: 1 } },
    });
    recordBuiltTree(p, identity, tree, {
      baseSha: SHA_A,
      state: 'ok',
      untracked: { 'gen2.js': { size: 2, ctimeMs: 2 } },
    });
    expect(builtTreeRecord(p, tree)?.untracked).toEqual({
      'gen2.js': { size: 2, ctimeMs: 2 },
    });
  });

  it("drops a tree's record, and only that tree's", () => {
    // `trees` is keyed by PATH and the base tree's path is fixed for the
    // review, so a record that outlives the sweep of the tree it describes
    // goes on certifying whatever is created there next — concretely, a
    // rebuild the whole-call budget cut short writes no new record and the
    // previous generation's `state:'ok'` entry answers for a tree that was
    // never built.
    //
    // 日本語
    // `trees` は「パス」をキーとし、ベースツリーのパスはレビューの間固定されている。そのため記述対象のツリーが
    // 掃除された後も残る記録は、次にそこに作られるものを認定し続けてしまう。具体的には、呼び出し全体の予算で
    // 打ち切られた再ビルドは新しい記録を書かず、前の世代の `state:'ok'` の項目が、一度もビルドされていない
    // ツリーについて答えてしまう。
    acquireLease();
    const p = baseTreeTrustPath(worktree, plan);
    const identity = runIdentity(worktree).identity;
    const { nonce } = establishTrust(p, identity, SHA_A);
    const tree = `${worktree}-base`;
    const sibling = `${worktree}-probe`;
    for (const t of [tree, sibling]) {
      recordBuiltTree(p, identity, t, {
        baseSha: SHA_A,
        state: 'ok',
        untracked: {},
      });
    }

    dropBuiltTree(p, identity, tree);
    expect(builtTreeRecord(p, tree)).toBeNull();
    expect(builtTreeRecord(p, sibling)).not.toBeNull();
    // The generation is untouched: dropping one tree is not a rotation.
    // 世代はそのまま。ツリーを 1 つ削除することは入れ替えではない。
    expect(JSON.parse(readFileSync(p, 'utf8')).nonce).toBe(nonce);

    // An identity that is not this file's drops nothing — the same boundary
    // `recordBuiltTree` keeps.
    // このファイルのものではない識別情報では何も削除しない。`recordBuiltTree` が守るのと同じ境界である。
    dropBuiltTree(p, identity + 60_000, sibling);
    expect(builtTreeRecord(p, sibling)).not.toBeNull();
  });

  it('records nothing across a missing file, an identity boundary, or a re-pinned base', () => {
    // No readable file → nothing to write into (a write could clobber state a
    // concurrent shard just established). A rotated-away identity or a
    // disagreeing base → the record belongs to a generation that is not this
    // file's, and writing it would certify across the boundary.
    //
    // 日本語
    // 読めるファイルがなければ書き込む先はない（書き込むと、並行シャードが確立したばかりの状態を上書きしかねない）。
    // 入れ替えで去った識別情報や食い違うベースなら、その記録はこのファイルの世代のものではなく、書き込むと境界を越えて認定してしまう。
    const p = baseTreeTrustPath(worktree, plan);
    acquireLease();
    const identity = runIdentity(worktree).identity;
    const tree = `${worktree}-base`;
    recordBuiltTree(p, identity, tree, {
      baseSha: SHA_A,
      state: 'ok',
      untracked: {},
    });
    expect(existsSync(p)).toBe(false);

    establishTrust(p, identity, SHA_A);
    recordBuiltTree(p, identity + 60_000, tree, {
      baseSha: SHA_A,
      state: 'ok',
      untracked: {},
    });
    expect(builtTreeRecord(p, tree)).toBeNull();
    recordBuiltTree(p, identity, tree, {
      baseSha: SHA_B,
      state: 'ok',
      untracked: {},
    });
    expect(builtTreeRecord(p, tree)).toBeNull();
  });
});
