/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: gitWorktreeService.ts の isRegisteredLinkedWorktree() と
// getMainWorktreePath() / getRepoTopLevel() を、実際の git で検証する結合テスト。
// 呼び出し元は agents/worktree-pin.ts（エージェントを特定の worktree に「ピン留め」する際の検証ゲート）。
// ピン留め先が本当にこのリポジトリに登録済みのリンク worktree（`git worktree add` で作られた副作業ツリー）
// かを判定し、そうでなければ拒否する。判定を誤ると、エージェントの git 操作がユーザーの
// メイン作業ツリーや別リポジトリに及ぶ（隔離の失敗）ため、偽装パスやパス名の罠を多数検証している。
// 用語: メイン作業ツリー（primary/main working tree）＝ `git init`/`clone` した本体、
// リンク worktree（linked worktree）＝ `git worktree add` で追加した作業ツリー。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitWorktreeService } from './gitWorktreeService.js';

// 【補足】各テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
// splice(0) は配列を空にしつつ中身を取り出す書き方。
const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 【補足】一時ディレクトリを作り、シンボリックリンクを解決した実パス（realpath）を返す。
function mkTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

// 【補足】作業ツリーにユーザー設定と最初のコミット（README.md）を作る。
// --no-verify はユーザー環境のグローバルフックで失敗・遅延しないようにするため。
function commitInitial(tree: string): void {
  execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: tree });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: tree });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: tree });
  fs.writeFileSync(path.join(tree, 'README.md'), 'hi\n');
  execFileSync('git', ['add', '.'], { cwd: tree });
  execFileSync('git', ['commit', '-q', '-m', 'init', '--no-verify'], {
    cwd: tree,
  });
}

function initRepoAt(repo: string): string {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  commitInitial(repo);
  return repo;
}

// 【補足】接頭辞付きの一時ディレクトリにリポジトリを作る短縮形。
const initRepo = (prefix: string) => initRepoAt(mkTmp(prefix));

// 【補足】テスト用に、リポジトリ内 .qwen/tmp/review-pr-1 へリンク worktree を作るヘルパー。
/** `git worktree add -b review-pr-1 <repo>/.qwen/tmp/review-pr-1 HEAD`. */
function addReviewWorktree(repo: string): string {
  const wt = path.join(repo, '.qwen', 'tmp', 'review-pr-1');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'review-pr-1', wt, 'HEAD'], {
    cwd: repo,
  });
  return wt;
}

// 【補足】repo を基点にした GitWorktreeService で target が登録済みリンク worktree かを問い合わせる短縮形。
const isLinked = (repo: string, target: string) =>
  new GitWorktreeService(repo).isRegisteredLinkedWorktree(target);

// Real git invocations (plus any user-global hooks) can take 10–20s per setup
// on slower runners; bump per-test and per-hook timeouts so the suite isn't
// flaky on CI, matching the sibling hooks/symlinks integration suites.
// 日本語
// 実際の git 呼び出し（とユーザーのグローバルフック）は遅いランナーでは準備 1 回に 10〜20 秒かかることがある。
// CI で不安定にならないよう、兄弟の hooks/symlinks 結合テストと同様にタイムアウトを延ばす。
describe('GitWorktreeService.isRegisteredLinkedWorktree() (real git)', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  // 【補足】メイン作業ツリー自身はリンク worktree ではないので false。
  it('returns false for the repository primary working tree', async () => {
    const repo = initRepo('qwen-linked-main-');
    expect(await isLinked(repo, repo)).toBe(false);
  });

  // 【補足】`git worktree add` で正規に作った worktree は true。
  it('returns true for a linked worktree created via `git worktree add`', async () => {
    const repo = initRepo('qwen-linked-wt-');
    expect(await isLinked(repo, addReviewWorktree(repo))).toBe(true);
  });

  it('returns false for a main tree whose .git is a FILE (separate-git-dir)', async () => {
    // `git init --separate-git-dir` leaves the main working tree carrying a
    // `.git` FILE rather than a directory — the exact case a "`.git` is a
    // file ⟹ linked worktree" heuristic would misclassify. Its --git-dir and
    // --git-common-dir still coincide, so it is correctly the main tree.
    // 日本語
    // `git init --separate-git-dir` を使うと、メイン作業ツリーの `.git` はディレクトリではなく
    // ファイルになる。「`.git` がファイルならリンク worktree」という経験則（heuristic）が誤判定する
    // まさにそのケース。それでも --git-dir と --git-common-dir は一致するので、正しくメインツリーと判定される。
    const base = mkTmp('qwen-linked-sep-');
    const tree = path.join(base, 'tree');
    const gitdir = path.join(base, 'gitdir');
    execFileSync('git', [
      'init',
      '-q',
      '-b',
      'main',
      `--separate-git-dir=${gitdir}`,
      tree,
    ]);
    commitInitial(tree);

    // Sanity: the heuristic this replaces would have been fooled here.
    // 日本語
    // 健全性確認: 置き換え前の経験則ならここで騙されていた（`.git` がファイルであることを確認）。
    expect(fs.statSync(path.join(tree, '.git')).isFile()).toBe(true);
    expect(await isLinked(tree, tree)).toBe(false);
  });

  it('returns false (fail-closed) for a path that is not a git repository', async () => {
    // rev-parse throws here, exercising the catch block that backs the
    // fail-closed contract: an unverifiable path is treated as "not linked"
    // so callers reject rather than mis-isolate.
    // 日本語
    // ここでは rev-parse が例外を投げ、fail-closed（判定できなければ安全側に倒す）の約束を支える
    // catch ブロックを通る。検証できないパスは「リンクされていない」とみなし、呼び出し側が
    // 誤った隔離をする代わりに拒否するようにする。
    const plain = mkTmp('qwen-linked-plain-');
    expect(await isLinked(plain, plain)).toBe(false);
  });

  it('matches a registered worktree through a symlinked input path', async () => {
    // The input path is canonicalized before matching against the registry,
    // so a symlinked path to a real linked worktree still resolves to it —
    // the macOS `/var → /private/var` case, reproduced with an explicit
    // symlink so it runs everywhere. Without the realpath the symlink path
    // would not match the registry's canonical entry and this would be false.
    // 日本語
    // 入力パスは登録簿と照合する前に正規化（canonicalize）されるので、実在するリンク worktree への
    // シンボリックリンクでもそれに解決される。macOS の `/var → /private/var` のケースを、どこでも
    // 動くよう明示的なシンボリックリンクで再現している。realpath が無いとシンボリックリンクのパスが
    // 登録簿の正規化済みエントリと一致せず、結果は false になってしまう。
    const repo = initRepo('qwen-linked-symlink-');
    const wt = addReviewWorktree(repo);
    const link = path.join(mkTmp('qwen-linked-symlink-lnk-'), 'wt-link');
    fs.symlinkSync(wt, link, 'dir');
    expect(await isLinked(repo, link)).toBe(true);
  });

  it('returns false for a fake worktree carrying a copied .git file (not registered)', async () => {
    // A directory with a `.git` file copied from a real linked worktree passes
    // a bare --git-dir vs --git-common-dir heuristic: it reports a per-worktree
    // git dir. But that entry's `gitdir` pointer names the REAL worktree, not
    // this copy, so verifying the pointer rejects it.
    // 日本語
    // 本物のリンク worktree から `.git` ファイルをコピーしたディレクトリは、単純な
    // --git-dir と --git-common-dir の比較では通ってしまう（worktree 固有の git dir を返すため）。
    // しかしその登録エントリの `gitdir` ポインタはコピー先ではなく「本物の」worktree を指しているので、
    // ポインタを検証すれば拒否できる。
    const repo = initRepo('qwen-linked-fake-');
    const realWt = addReviewWorktree(repo);
    const fake = path.join(repo, 'fake-wt');
    fs.mkdirSync(fake);
    fs.copyFileSync(path.join(realWt, '.git'), path.join(fake, '.git'));
    expect(await isLinked(repo, fake)).toBe(false);
  });

  it('returns false for a fabricated .git chain that names itself (not in the repo registry)', async () => {
    // Everything a candidate-side check would read is attacker-controlled:
    // `<target>/.git` names a git dir the attacker also owns, whose `commondir`
    // can point at the real repo and whose `gitdir` can point back at itself.
    // Only reading `<commonDir>/worktrees/*` on the REPO side defeats this.
    // 日本語
    // 候補側（判定対象パス側）で読める情報はすべて攻撃者が制御できる: `<target>/.git` は攻撃者が
    // 所有する git dir を指せるし、その `commondir` は本物のリポジトリを、`gitdir` は自分自身を指せる。
    // これを破れるのは、リポジトリ側の `<commonDir>/worktrees/*` を読むことだけ。
    const repo = initRepo('qwen-linked-fabricated-');
    const realWt = addReviewWorktree(repo);
    const evil = path.join(repo, 'evil');
    const fakeGitDir = path.join(evil, 'fakegit');
    fs.mkdirSync(fakeGitDir, { recursive: true });
    fs.writeFileSync(path.join(evil, '.git'), `gitdir: ${fakeGitDir}\n`);
    fs.writeFileSync(
      path.join(fakeGitDir, 'commondir'),
      `${path.join(repo, '.git')}\n`,
    );
    fs.writeFileSync(
      path.join(fakeGitDir, 'gitdir'),
      `${path.join(evil, '.git')}\n`,
    );
    fs.writeFileSync(path.join(fakeGitDir, 'HEAD'), 'ref: refs/heads/main\n');

    const svc = new GitWorktreeService(repo);
    expect(await svc.isRegisteredLinkedWorktree(evil)).toBe(false);
    // Sanity: the genuine worktree still validates.
    // 日本語
    // 健全性確認: 本物の worktree は引き続き検証を通る。
    expect(await svc.isRegisteredLinkedWorktree(realWt)).toBe(true);
  });

  it('returns false for a stale registry record whose path was recreated as a plain directory', async () => {
    // Deleting a worktree directory without `git worktree remove`/`prune`
    // leaves the record in `git worktree list` (tagged `prunable`) for
    // gc.worktreePruneExpire (3 months by default). If the path is then
    // recreated as an ordinary directory, a registry-list match would accept
    // it — and `git rev-parse --show-toplevel` there resolves to the MAIN
    // checkout, so the pinned agent's git commands would hit the user's tree.
    // Probing the path itself catches this: with no `.git` of its own, git
    // resolves it into the main repo, where --git-dir == --git-common-dir.
    // 日本語
    // `git worktree remove`/`prune` を使わずに worktree のディレクトリを消すと、その記録は
    // `git worktree list` に（`prunable` 付きで）gc.worktreePruneExpire（既定 3 か月）の間残る。
    // その後同じパスが普通のディレクトリとして作り直されると、登録簿の一覧照合だけでは受け入れてしまう。
    // しかもそこで `git rev-parse --show-toplevel` を実行するとメインのチェックアウトに解決されるため、
    // ピン留めされたエージェントの git コマンドがユーザーの作業ツリーに当たってしまう。
    // パス自体を調べればこれを検出できる: 自前の `.git` が無いので git はメインリポジトリに解決し、
    // そこでは --git-dir == --git-common-dir になる。
    const repo = initRepo('qwen-linked-stale-');
    const wt = addReviewWorktree(repo);
    fs.rmSync(wt, { recursive: true, force: true }); // NOT `worktree remove` （`worktree remove` ではない＝登録が残る）
    fs.mkdirSync(wt, { recursive: true }); // recreated as a plain directory （普通のディレクトリとして作り直す）
    expect(await isLinked(repo, wt)).toBe(false);
  });

  // A path component containing a newline is not representable on Win32 (the
  // embedded `C:` makes it an invalid path), so `git worktree add` errors out.
  // The injection this guards against cannot occur there either.
  // 日本語
  // 改行を含むパス要素は Win32 では表現できない（埋め込まれた `C:` で不正なパスになる）ため、
  // `git worktree add` がエラーになる。このテストが防ぐ注入攻撃もそこでは起こり得ないのでスキップする。
  it.skipIf(process.platform === 'win32')(
    'is not fooled by a worktree path containing a newline that fakes a registry entry',
    async () => {
      // A worktree whose path embeds "\nworktree <other>" would inject a bogus
      // record into any newline-split parse of `git worktree list --porcelain`.
      // Verifying the registry pointer for the one probed path sidesteps that
      // class of bug entirely — no list is parsed, on any git version.
      // 日本語
      // パスに "\nworktree <other>" を埋め込んだ worktree は、`git worktree list --porcelain` を
      // 改行で分割して解析する処理に偽の記録を注入できてしまう。調べる 1 つのパスについて登録簿のポインタを
      // 検証する方式なら、一覧をそもそも解析しないので、どの git バージョンでもこの種のバグを丸ごと回避できる。
      const repo = initRepo('qwen-linked-nl-');
      const fake = path.join(repo, 'fake');
      fs.mkdirSync(fake);
      const evil = `${path.join(repo, 'evil')}\nworktree ${fake}`;
      execFileSync('git', ['worktree', 'add', '-b', 'evil', evil, 'HEAD'], {
        cwd: repo,
      });

      const svc = new GitWorktreeService(repo);
      // The injected path must NOT be accepted as a registered worktree.
      // 日本語
      // 注入されたパスを登録済み worktree として受け入れてはならない。
      expect(await svc.isRegisteredLinkedWorktree(fake)).toBe(false);
      // ...while the real (awkwardly named) worktree still validates.
      // 日本語
      // ……一方、本物の（変な名前の）worktree は引き続き検証を通る。
      expect(await svc.isRegisteredLinkedWorktree(evil)).toBe(true);
    },
  );
});

// 【補足】getMainWorktreePath() は `git worktree list --porcelain` の先頭エントリからメイン作業ツリーの
// パスを求める。worktree-pin.ts はこれを「どのリポジトリの登録簿で検証するか」の基点（anchor）に使う。
// 解析結果が信用できないときは null を返し、呼び出し側は getRepoTopLevel()（`--show-toplevel`）に
// フォールバックする。
describe('GitWorktreeService.getMainWorktreePath() (real git)', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  it('answers the main tree even when called from inside a linked worktree', async () => {
    // The anchor this PR re-anchored on: `--show-toplevel` from a linked
    // worktree names the worktree's OWN root, which spuriously refused
    // sibling pins. The porcelain listing names the main tree regardless of
    // the calling worktree.
    // 日本語
    // この PR で基点を付け替えた理由: リンク worktree 内から `--show-toplevel` を実行すると worktree 自身の
    // ルートを返すため、兄弟の worktree へのピン留めが誤って拒否されていた。porcelain 形式の一覧は
    // 呼び出し元の worktree に関係なくメインツリーを返す。
    const repo = initRepo('qwen-mainpath-wt-');
    const wt = addReviewWorktree(repo);

    const fromWorktree = new GitWorktreeService(wt);
    // Git emits forward slashes on Windows while `repo`/`wt` come from
    // Node's fs APIs (backslashes); compare normalized forms so this asserts
    // the resolved path, not the platform's separator style.
    // 日本語
    // Windows では git はスラッシュ区切りを出力するが、`repo`/`wt` は Node の fs API 由来（バックスラッシュ）。
    // 区切り文字の流儀ではなく解決されたパス自体を検証するため、正規化した形で比較する。
    const mainFromWorktree = (await fromWorktree.getMainWorktreePath()) ?? '';
    expect(path.normalize(mainFromWorktree)).toBe(path.normalize(repo));
    const topFromWorktree = (await fromWorktree.getRepoTopLevel()) ?? '';
    expect(path.normalize(topFromWorktree)).toBe(path.normalize(wt));
    const fromMain = new GitWorktreeService(repo);
    const mainFromMain = (await fromMain.getMainWorktreePath()) ?? '';
    expect(path.normalize(mainFromMain)).toBe(path.normalize(repo));
  });

  // Newline path components are not representable on Win32. Each row clones a
  // repository into `<outer>/sub/<leaf>`, a main-tree path with a newline:
  // - `\nR1`: the newline splits the porcelain first entry, and the truncated
  //   prefix can fall inside a DIFFERENT repository, against whose worktree
  //   registry the pin gate would then validate. The parse must refuse it so
  //   callers fall back to `--show-toplevel`, a single value in which interior
  //   newlines survive.
  // - `\ndetached` and `tree\n`: the parse check catches a remainder that is
  //   NOT attribute-shaped, but an attribute-shaped remainder (`detached`) or
  //   a path ending right at a newline parses cleanly. The anchor is trusted
  //   only after a round-trip: `rev-parse --git-common-dir` at the truncated
  //   prefix must agree with this repository's common dir. Here the prefix
  //   falls inside the enclosing repository (first) or nowhere at all
  //   (second), so both anchors are refused and the `--show-toplevel`
  //   fallback keeps the path intact.
  // 日本語
  // 改行を含むパス要素は Win32 では表現できない。各行（each のケース）では、リポジトリを
  // `<outer>/sub/<leaf>` に clone し、改行を含むメインツリーのパスを作る:
  // - `\nR1`: 改行で porcelain の先頭エントリが分断され、切り詰められた前半部分が「別の」リポジトリ内を
  //   指すことがある。するとピン留めゲートはそのリポジトリの worktree 登録簿で検証してしまう。
  //   解析はこれを拒否し、呼び出し側を `--show-toplevel`（途中の改行も保たれる単一の値）に
  //   フォールバックさせなければならない。
  // - `\ndetached` と `tree\n`: 解析時のチェックは属性らしくない残り部分は検出できるが、属性の形をした
  //   残り（`detached`）や、ちょうど改行で終わるパスは正常に解析できてしまう。そこで基点は往復確認
  //   （round-trip）の後でだけ信用する: 切り詰めた前半で `rev-parse --git-common-dir` を実行し、
  //   このリポジトリの common dir と一致しなければならない。ここでは前半が外側のリポジトリ内（1 つ目）か
  //   どこでもない場所（2 つ目）を指すため、どちらの基点も拒否され、`--show-toplevel` へのフォールバックで
  //   パスが正しく保たれる。
  // 【補足】it.each は表（配列）の各行で同じテストを繰り返す。'%s' にはタイトル列が入る。
  // 期待値: getMainWorktreePath() は null（信用できない）、getRepoTopLevel() は改行込みの正しいパス。
  it.skipIf(process.platform === 'win32').each([
    [
      'refuses the truncated anchor when the main-tree path contains a newline',
      'qwen-mainpath-outer-',
      '\nR1',
    ],
    [
      'refuses a truncated anchor whose remainder is attribute-shaped',
      'qwen-mainpath-attr-',
      '\ndetached',
    ],
    [
      'refuses a truncated anchor when the main-tree path ends with a newline',
      'qwen-mainpath-trailnl-',
      'tree\n',
    ],
  ])('%s', async (_title, prefix, leaf) => {
    const outer = initRepo(prefix);
    const nlRepo = path.join(outer, 'sub', leaf);
    fs.mkdirSync(path.dirname(nlRepo), { recursive: true });
    execFileSync('git', ['clone', '-q', outer, nlRepo], { cwd: outer });

    const svc = new GitWorktreeService(nlRepo);
    expect(await svc.getMainWorktreePath()).toBeNull();
    expect(await svc.getRepoTopLevel()).toBe(nlRepo);
  });

  // git's command stdout is LF-terminated on all platforms, so a trailing CR
  // in the `--show-toplevel` / porcelain answer is part of the directory
  // name, not a line terminator. Stripping it mutates the anchor into the
  // CR-less sibling path — and when another repository lives there, the pin
  // gate consults THAT repository's worktree registry and accepts its
  // worktree. (A trailing CR is not representable on Win32.)
  // 日本語
  // git のコマンド出力はどのプラットフォームでも LF 終端なので、`--show-toplevel` や porcelain の
  // 応答の末尾にある CR（\r）は行末記号ではなくディレクトリ名の一部である。これを取り除くと基点が
  // CR の無い兄弟パスに化け、そこに別リポジトリがあると、ピン留めゲートは「その」リポジトリの
  // worktree 登録簿を参照してその worktree を受け入れてしまう。（末尾 CR は Win32 では表現できない。）
  // 【補足】このテストでは `repo\r`（検証対象）と `repo`（兄弟、罠）の 2 リポジトリを並べ、
  // それぞれに worktree を作って、他方の worktree を受け入れないことを確認する。
  it.skipIf(process.platform === 'win32')(
    'preserves a trailing CR in the repository directory name',
    async () => {
      const base = mkTmp('qwen-mainpath-cr-');
      const crRepo = path.join(base, 'repo\r');
      fs.mkdirSync(crRepo);
      initRepoAt(crRepo);
      const sibling = path.join(base, 'repo');
      fs.mkdirSync(sibling);
      initRepoAt(sibling);
      const foreignWt = path.join(sibling, 'wt');
      execFileSync('git', ['worktree', 'add', '-b', 'fbranch', foreignWt], {
        cwd: sibling,
      });
      const ownWt = path.join(crRepo, 'wt');
      execFileSync('git', ['worktree', 'add', '-b', 'sbranch', ownWt], {
        cwd: crRepo,
      });

      const svc = new GitWorktreeService(crRepo);
      const main = await svc.getMainWorktreePath();
      const top = await svc.getRepoTopLevel();
      expect(main).toBe(crRepo);
      expect(top).toBe(crRepo);
      // worktree-pin.ts anchors the registry gate at `main ?? top ?? cwd`:
      // a mutated anchor would read the sibling's registry and accept its
      // worktree as a pin target of THIS repository.
      // 日本語
      // worktree-pin.ts は登録簿ゲートの基点を `main ?? top ?? cwd` で決める（`??` は左が null/undefined の
      // ときだけ右を使う演算子）。基点が化けると兄弟の登録簿を読み、その worktree を「この」リポジトリの
      // ピン留め先として受け入れてしまう。
      const gate = new GitWorktreeService(main ?? top ?? crRepo);
      expect(await gate.isRegisteredLinkedWorktree(foreignWt)).toBe(false);
      expect(await gate.isRegisteredLinkedWorktree(ownWt)).toBe(true);
    },
  );
});
