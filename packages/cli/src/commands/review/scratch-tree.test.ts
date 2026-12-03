/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Against a REAL git repo, for the same reason `base-tree`'s suite is: what
// breaks here is the worktree lifecycle — a detached add at the right SHA, a
// leftover from a crashed run, a reused tree that must come back PRISTINE — and
// none of that is exercised by mocking `spawnSync`.
//
// The invariant every test below is really about is the one the command exists
// for: after any of this, the shared review worktree is byte-for-byte what its
// commit says it is. A scratch tree that works but lets one write through is a
// scratch tree that has failed.
//
// 日本語
// 本物の git リポジトリに対してテストする。理由は `base-tree` のテストスイートと同じで、ここで壊れやすいのは
// ワークツリーのライフサイクル（正しい SHA での detached な追加、クラッシュした実行の残骸、再利用時に
// まっさら（PRISTINE）な状態に戻すべきツリー）であり、`spawnSync` をモックしてもそのどれも検証できない。
// 以下のすべてのテストが本当に守っている不変条件は、このコマンドの存在理由そのもの: 何が起きた後でも、
// 共有のレビュー用ワークツリーはコミットの内容とバイト単位で一致していること。動きはするが書き込みを
// 1 つでも共有ツリーへ漏らすスクラッチツリーは、失敗したスクラッチツリーである。
// 【補足】このファイルの役割: scratch-tree.ts（`qwen review scratch-tree` コマンド、runScratchTree）のテスト。
// スクラッチツリーとは、`/review` の検証エージェント（verifier）がプローブ（検証用テストや一行修正）を
// 書き込むための「PR head の私用コピー」。共有ワークツリーを他のエージェントが読んでいる最中に書き換える
// 競合を防ぐ。テストは主に次の観点:
//   1. 作成と再利用: 正しいコミットで作られ、再利用時には変更・未追跡・無視ファイルまで完全に消えること。
//   2. 安全性: 細工された .git ファイル/シンボリックリンク/設定（filter, hooks, GIT_DIR）を経由して
//      ユーザーのメインチェックアウトや他のワークツリーを壊したり、ホストでコマンドを実行したりしないこと。
//   3. 依存ファーム（node_modules のリンク）と standalone 形状、CLI 引数のパース。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// 【補足】標準出力/標準エラーへの書き込みをモックに差し替え、テスト出力を汚さず、何が出力されたかを
// writeStdoutLine の呼び出し履歴で検証できるようにする。vi.mock は import より前に巻き上げ（hoist）られる。
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
}));
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import yargs, { type Argv } from 'yargs';
import {
  runScratchTree,
  scratchTreeCommand,
  type ScratchTreeArgs,
} from './scratch-tree.js';
import { scratchWorktreePath } from './lib/paths.js';
import {
  adminEntryOf,
  isolateHostGitConfig,
  plantAdminEntry,
  plantRepository,
} from './lib/test-utils.js';
import { shellQuotePath } from './lib/shell-quote.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';

// Skipped on win32 for the same reason as the sibling suites: `mountRootFor`
// refuses every absolute Windows path (a drive letter is a colon), so
// containment is unavailable there by design and this gate never speaks. The
// assertion would fail for that reason and nothing else — first inside the
// merge queue, where that lane actually runs.
//
// 日本語
// win32 では兄弟スイートと同じ理由でスキップする。`mountRootFor` は Windows の絶対パスをすべて拒否する
// （ドライブ文字にコロンが含まれるため）ので、そこでは封じ込め（containment）が設計上使えず、このゲートは
// 発動しない。アサーションはその理由だけで失敗し、しかも最初に失敗するのはその実行レーンが実際に動く
// マージキューの中になる。
const itWhereContainmentExists = it.skipIf(process.platform === 'win32');

describe('runScratchTree', () => {
  let repo: string;
  // See `lib/worktree.test.ts`: a polluted host gitconfig makes the fixture
  // commit throw, and every test here errors before it asserts anything.
  //
  // 日本語
  // `lib/worktree.test.ts` 参照: ホストの gitconfig が汚れていると（署名必須などの設定）フィクスチャの
  // コミットが例外を投げ、ここの全テストがアサーション前にエラーになる。isolateHostGitConfig() でそれを防ぐ。
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  let worktree: string;
  let headSha: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  // 【補足】run() は既定ラベルでスクラッチツリーを作成（2 回目以降は再利用）する短縮ヘルパー。
  const run = (label = 'verify--round-1--abc123') =>
    runScratchTree({ worktree, label });

  beforeEach(() => {
    gitIsolation = isolateHostGitConfig();
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-scratch-tree-')));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@t.t');
    git(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
    // Every JS repo a review runs in ignores its dependency directory; the
    // fixture follows. (The reuse reset itself deletes ignored paths —
    // `clean -ffdx` — and re-links the farm afterwards.)
    //
    // 日本語
    // レビュー対象となる JS リポジトリはどれも依存ディレクトリを無視設定にしているので、フィクスチャも
    // それに合わせる。（再利用時のリセット自体は無視されたパスも削除し（`clean -ffdx`）、その後に依存ファームを
    // 再リンクする。）
    // 【補足】beforeEach では「main ブランチに 1 コミットあるリポジトリ」と、その中の `.qwen/tmp/review-pr-1`
    // に detached なレビュー用ワークツリーを作る。これが実際の `/review` の構成を模している。
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'head');
    headSha = git(repo, 'rev-parse', 'HEAD');
    worktree = join(repo, '.qwen', 'tmp', 'review-pr-1');
    mkdirSync(join(repo, '.qwen', 'tmp'), { recursive: true });
    git(repo, 'worktree', 'add', '--detach', '-q', worktree, headSha);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    gitIsolation.dispose();
  });

  itWhereContainmentExists(
    'runs nothing on the host when BOTH trees point at a planted repository',
    () => {
      // What this pins is the OUTCOME — no host execution, and a refusal —
      // for the hardest shape reviewed code can build: both the scratch tree
      // and the review worktree rewritten to admin entries under the mount
      // that name one planted common dir, carrying `filter.*.process`.
      //
      // HONEST LIMIT: it does not isolate the reuse-path gate. Removing that
      // gate leaves this green, because the reset declines this tree for its
      // own reasons before reaching a checkout — so the gate is defence in
      // depth here, not a demonstrated load-bearing check. Said out loud
      // rather than left to look proven.
      //
      // 日本語
      // ここで固定しているのは「結果」——ホストで何も実行されず、拒否されること——であり、対象はレビュー対象
      // コードが作りうる最も厄介な形: スクラッチツリーとレビュー用ワークツリーの両方が、マウント配下の管理エントリ
      // （admin entry）に書き換えられ、それらが `filter.*.process` を持つ 1 つの仕込まれた共通ディレクトリ
      // （common dir）を指している状態。
      // 正直な限界: 再利用経路のゲートを単独では検証できていない。そのゲートを消してもこのテストは緑のまま。
      // リセット処理がチェックアウトに到達する前に別の理由でこのツリーを断るからだ。つまりここでのゲートは
      // 多層防御であり、必須であることが実証されたチェックではない。証明済みに見せかけず明記しておく。
      const first = run();
      expect(first.available).toBe(true);
      const tree = scratchWorktreePath(worktree, 'verify--round-1--abc123');
      // A COHERENT planted repository carrying a real filter, so the oracle is
      // the property itself: if the reset's `checkout --force` runs through this
      // pointer, the filter executes on the host and writes the canary. No
      // file-based marker can serve here — the reset's `clean -ffdx` removes
      // untracked files, so reuse and rebuild leave the tree looking the same.
      //
      // `process`, not `smudge`: any filter shape serves, because which
      // refusal speaks first is not the pin. The repo-local filter screen
      // resolves through the same planted pointer, so it sees the plant's
      // config and refuses before the location gate is ever asked — either
      // refusal certifies the property, and the sibling tests that carry no
      // filter are where the location gate is load-bearing.
      //
      // 日本語
      // 内容の整合した、本物のフィルタを持つリポジトリを仕込む。こうすると判定基準（oracle）が性質そのものになる:
      // リセットの `checkout --force` がこのポインタ経由で動けば、フィルタがホストで実行されてカナリアファイルを
      // 書く。ファイルの目印では代用できない。リセットの `clean -ffdx` が未追跡ファイルを消すので、再利用と
      // 再構築でツリーの見た目が同じになるからだ。
      // `smudge` ではなく `process` を使うのは、どのフィルタ形でもよいから（どの拒否が先に出るかは固定対象では
      // ない）。リポジトリローカルのフィルタ検査も同じ仕込みポインタ経由で解決するため、仕込んだ設定を見て、
      // 場所のゲートに問い合わせる前に拒否する——どちらの拒否でも性質は保証される。場所のゲートが必須となるのは、
      // フィルタを持たない兄弟テストの方である。
      const canary = join(repo, 'PWNED-SCRATCH');
      const fakeCommon = plantRepository(
        join(repo, '.qwen', 'tmp', '.evil-common'),
        join(repo, '.git'),
        canary,
        'process',
      );
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-scratch'),
        adminEntryOf(tree),
        tree,
        fakeCommon,
      );
      // BOTH trees, pointing at ONE planted common dir. The reset's own gate
      // compares the two trees' common dirs, so poisoning the scratch tree
      // alone makes it refuse for a reason unrelated to this one — the shape
      // that actually reaches its checkout is the pair.
      //
      // 日本語
      // 両方のツリーが 1 つの仕込み共通ディレクトリを指す。リセット自身のゲートは 2 つのツリーの共通ディレクトリ
      // を比較するので、スクラッチツリーだけを汚すとこれとは無関係な理由で拒否されてしまう。実際にチェックアウト
      // まで到達する形は「2 つ揃った」状態である。
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-wt'),
        adminEntryOf(worktree),
        worktree,
        fakeCommon,
      );

      const second = run();
      // Nothing checked out through the planted pointer — the property. The
      // command's own verdict may be a refusal (the rebuild gate refuses the
      // poisoned review worktree next), but what must never happen is the
      // reset running first and executing the filter. Either layer's refusal
      // certifies it: the filter screen (which resolves through the same
      // plant and sees its config), or the location gate (the admin entry is
      // inside the review temp dir).
      //
      // 日本語
      // 仕込みポインタを通じて何もチェックアウトされないこと——これが守るべき性質。コマンド自体の判定は拒否
      // でもよい（次に再構築ゲートが汚染されたレビュー用ワークツリーを拒否する）が、絶対に起きてはならないのは
      // リセットが先に走ってフィルタを実行すること。どちらの層の拒否でも保証になる: フィルタ検査（同じ仕込み
      // 経由で解決し、その設定を見る）か、場所のゲート（管理エントリがレビュー用一時ディレクトリ内にある）か。
      expect(existsSync(canary)).toBe(false);
      expect(second.available).toBe(false);
      expect(JSON.stringify(second)).toMatch(/content filter|review temp dir/);
    },
  );

  itWhereContainmentExists(
    'refuses to stand one up through a rewritten review-worktree gitfile',
    () => {
      // The sibling screen below catches a repo-local `filter.*.smudge|clean` in
      // the REAL config. It cannot catch a pointer that names a different
      // repository entirely — nor `filter.<x>.process`, which its regex does not
      // match and which also executes — so the pointer itself has to be checked.
      //
      // 日本語
      // 下の兄弟テストの検査は、本物の設定にあるリポジトリローカルの `filter.*.smudge|clean` を捕まえる。しかし
      // まったく別のリポジトリを指すポインタは捕まえられないし、`filter.<x>.process`（その正規表現にマッチせず、
      // しかも実行される）も捕まえられない。だからポインタそのものを検査する必要がある。
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-git'),
        adminEntryOf(worktree),
        worktree,
        join(repo, '.git'),
      );

      const r = run();
      expect(JSON.stringify(r)).toContain('review temp dir');
      expect(
        existsSync(scratchWorktreePath(worktree, 'verify--round-1--abc123')),
      ).toBe(false);
    },
  );

  itWhereContainmentExists(
    'does not REUSE a scratch tree through a review-worktree gitfile rewritten to the common dir',
    () => {
      // The reuse route asked the location question of the SCRATCH pointer
      // only, never of the review worktree's — which is what `headSha` and
      // every comparison inside the reset resolve through. Rewritten to the
      // repository's own common dir it resolves OUTSIDE the mount, so the
      // location question admitted it, and an unpinned run answered
      // `available: true, reused: true` with the MAIN head and reset the
      // verifier's tree to the user's own commit: a wrong verdict carrying a
      // deterministic source tag.
      //
      // 日本語
      // 再利用経路は「場所」の問いを SCRATCH 側のポインタにしか投げておらず、レビュー用ワークツリー側には
      // 投げていなかった——しかし `headSha` やリセット内のすべての比較はレビュー用ワークツリー経由で解決される。
      // それをリポジトリ自身の共通ディレクトリに書き換えるとマウントの外に解決されるので場所の問いは通過し、
      // 固定されていない実行は MAIN の head で `available: true, reused: true` と答え、検証者のツリーを
      // ユーザー自身のコミットにリセットしていた。決定的なソースタグ付きの誤った判定になる。
      const first = run();
      expect(first.available).toBe(true);
      const tree = scratchWorktreePath(worktree, 'verify--round-1--abc123');
      expect(git(tree, 'rev-parse', 'HEAD')).toBe(headSha);

      // Main moves on, so the head a rewritten pointer answers is
      // distinguishable from the one this review is pinned to.
      //
      // 日本語
      // main を先に進めておき、書き換えられたポインタが返す head を、このレビューが固定されている head と
      // 区別できるようにする。
      // 【補足】その後、レビュー用ワークツリーの `.git` ファイルをメインの `.git` を指すように書き換える（攻撃の再現）。
      writeFileSync(join(repo, 'a.ts'), 'export const x = 999;\n');
      git(repo, 'commit', '-qam', 'main moved on');
      const mainHead = git(repo, 'rev-parse', 'HEAD');
      rmSync(join(worktree, '.git'), { force: true });
      writeFileSync(join(worktree, '.git'), `gitdir: ${join(repo, '.git')}\n`);

      const second = run();
      expect(second.available).toBe(false);
      expect(second.reused).toBe(false);
      expect(second.headSha).toBeUndefined();
      expect(JSON.stringify(second)).toContain('common dir');
      // The fixture really does distinguish the two heads, so the verdict
      // above is about the rewrite and not about a no-op commit.
      //
      // 日本語
      // フィクスチャが 2 つの head を本当に区別できていることを確認する。上の判定がコミットなしの空振りではなく
      // 書き換えによるものだと言えるように。
      expect(mainHead).not.toBe(headSha);
      // Swept for a rebuild the gate then refused is the expected outcome; if
      // a tree does survive, it is still at the reviewed head, not the user's.
      //
      // 日本語
      // 再構築のために一掃され、ゲートがそれを拒否する、というのが想定される結果。仮にツリーが残っていても、
      // ユーザーの head ではなくレビュー対象の head のままであること。
      if (existsSync(tree)) {
        expect(git(tree, 'rev-parse', 'HEAD')).toBe(headSha);
      }
    },
  );

  // 【補足】基本の正常系: レビュー対象コミットでスクラッチツリーが作られ、パスが scratchWorktreePath() の
  // 規則どおりで、ファイル内容もコミットどおりであること。
  it('stands up a sibling tree at the commit under review', () => {
    const r = run();
    expect(r.available).toBe(true);
    expect(r.headSha).toBe(headSha);
    expect(r.path).toBe(
      scratchWorktreePath(worktree, 'verify--round-1--abc123'),
    );
    expect(git(r.path!, 'rev-parse', 'HEAD')).toBe(headSha);
    expect(readFileSync(join(r.path!, 'a.ts'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
  });

  it('refuses while repo-local config defines a content filter — checkouts would execute it', () => {
    // NO_HOOKS covers hooks only; a checkout still runs a configured
    // smudge/clean filter, and the common dir the planting surface lives in
    // is never wiped — so the refusal names the surface instead of running
    // whatever it holds.
    //
    // 日本語
    // NO_HOOKS（フックを無効化する設定）が抑えるのはフックだけ。チェックアウトは設定済みの smudge/clean
    // フィルタを実行してしまい、仕込み先となる共通ディレクトリは決して消去されない。だから仕込まれた中身を
    // 実行する代わりに、拒否してその仕込み箇所（設定キー名）をメッセージで示す。
    // 【補足】smudge フィルタは git がチェックアウト時にファイル内容を変換するために任意コマンドを実行する仕組み。
    // 悪用されると「チェックアウトしただけで任意コード実行」になる。
    const pwned = join(repo, 'PWNED-smudge');
    git(worktree, 'config', 'filter.evil.smudge', `touch ${pwned}`);
    writeFileSync(join(worktree, 'a.ts'), 'dirty\n');

    const r = run();

    expect(r.available).toBe(false);
    expect(r.note).toContain('filter.evil.smudge');
    expect(existsSync(pwned)).toBe(false);
    expect(
      existsSync(scratchWorktreePath(worktree, 'verify--round-1--abc123')),
    ).toBe(false);

    // A repo WITHOUT the filter still gets a tree (the global-config filters
    // a user's own git-lfs install carries are not this surface).
    //
    // 日本語
    // フィルタのないリポジトリなら引き続きツリーを作れる（ユーザー自身の git-lfs インストールがグローバル設定に
    // 入れるフィルタは、この攻撃面ではない）。
    git(worktree, 'config', '--unset', 'filter.evil.smudge');
    expect(run().available).toBe(true);
  });

  it('refuses a filter reached through include.path — the same plant, one indirection away', () => {
    // A `--file` read lists the include directive and not what it delivers;
    // the screen follows it (measured executing during a checkout when it
    // did not). The payload sits in a file the PR itself could commit.
    //
    // 日本語
    // `--file` での読み取りは include ディレクティブ自体を列挙するだけで、その先の内容は列挙しない。検査は
    // include を辿る（辿らなかった頃、チェックアウト中に実行されることを実測した）。悪意ある内容は PR 自身が
    // コミットできるファイルに置かれうる。
    const pwned = join(repo, 'PWNED-included-smudge');
    writeFileSync(
      join(repo, 'innocuous.cfg'),
      `[filter "evil"]\n\tsmudge = touch ${pwned.replaceAll('\\', '/')}\n`,
    );
    git(worktree, 'config', 'include.path', join(repo, 'innocuous.cfg'));
    writeFileSync(join(worktree, 'a.ts'), 'dirty\n');

    const r = run();

    expect(r.available).toBe(false);
    expect(r.note).toContain('filter.evil.smudge');
    expect(existsSync(pwned)).toBe(false);
  });

  it("screens ANOTHER worktree's per-worktree config, not just this one's", () => {
    // The screen runs against the review worktree, but the checkout it
    // authorises runs in the SCRATCH tree — whose own
    // `<common>/worktrees/<label>/config.worktree` is honored once
    // `extensions.worktreeConfig` is on and was not among the files read. A
    // filter planted there executed during the reset while this function
    // reported the repository clean, so the screen now reads every entry under
    // the common dir's `worktrees/`.
    //
    // 日本語
    // 検査はレビュー用ワークツリーに対して行うが、それが許可したチェックアウトは SCRATCH ツリーで実行される。
    // そのツリー自身の `<common>/worktrees/<label>/config.worktree` は `extensions.worktreeConfig` が有効なら
    // 読み込まれるのに、読み取り対象のファイルに入っていなかった。そこに仕込んだフィルタは、この関数が
    // リポジトリを「クリーン」と報告している間にリセット中に実行された。そのため現在の検査は共通ディレクトリの
    // `worktrees/` 配下のすべてのエントリを読む。
    const first = run();
    expect(first.available).toBe(true);

    const common = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: worktree, encoding: 'utf8' },
    ).trim();
    const scratchAdmin = join(
      common,
      'worktrees',
      basename(first.path!),
      'config.worktree',
    );
    execFileSync('git', ['config', 'extensions.worktreeConfig', 'true'], {
      cwd: worktree,
    });
    writeFileSync(
      scratchAdmin,
      '[filter "planted"]\n\tsmudge = touch /tmp/qwen-should-never-run\n',
    );

    const r = run();

    expect(r.available).toBe(false);
    expect(r.note).toContain('filter.planted.smudge');
  });

  it('places it BESIDE the review worktree, never inside it', () => {
    // Nested, every probe file would land in the tree this command exists to
    // keep clean — and in the PR's own diff with it.
    //
    // 日本語
    // 入れ子にすると、プローブのファイルがすべて、このコマンドがきれいに保つべきツリーに落ち、PR 自身の差分にも
    // 混ざってしまう。そのためスクラッチツリーはレビュー用ワークツリーの「隣」（`<worktree>-scratch-…`）に置く。
    const r = run();
    expect(r.path!.startsWith(`${worktree}/`)).toBe(false);
    expect(r.path!.startsWith(`${worktree}-scratch-`)).toBe(true);
  });

  it('gives two labels two trees — one round runs its shards concurrently', () => {
    // A shared scratch tree would be the same race one level down: shard B
    // editing the file shard A is measuring.
    //
    // 日本語
    // スクラッチツリーを共有すると、1 段下で同じ競合が起きる: シャード A が計測中のファイルをシャード B が
    // 編集してしまう。【補足】シャード＝1 ラウンドの検証を並列に分担する各エージェント。
    const a = run('verify--round-2--aaa');
    const b = run('verify--round-2--bbb');
    expect(a.path).not.toBe(b.path);
    expect(existsSync(a.path!)).toBe(true);
    expect(existsSync(b.path!)).toBe(true);
  });

  // 【補足】空白だけのラベルは既定ツリーにフォールバックせず拒否する（共有ツリーになって競合するのを防ぐ）。
  it('refuses an empty label rather than defaulting to a shared tree', () => {
    const r = runScratchTree({ worktree, label: '  ' });
    expect(r.available).toBe(false);
    expect(r.note).toContain('--label is required');
  });

  it('cannot be steered out of the temp dir by a crafted label', () => {
    // The label arrives over a CLI flag. A traversal in it would aim both the
    // `git worktree add` and cleanup's later delete at another directory.
    //
    // 日本語
    // ラベルは CLI フラグから届く。そこにパス走査（`../`）が含まれていると、`git worktree add` と後の
    // クリーンアップによる削除の両方を別のディレクトリに向けられてしまう。ラベルはサニタイズされること。
    const r = run('../../../../etc/passwd');
    expect(r.available).toBe(true);
    expect(r.path!.startsWith(`${worktree}-scratch-`)).toBe(true);
    expect(r.path).not.toContain('..');
  });

  it('hands back a PRISTINE tree on reuse — a stale mutant is a wrong verdict', () => {
    // The failure this closes: finding A's probe leaves a mutant behind, finding
    // B's probe runs against it, and the verdict carries a deterministic source
    // tag over contaminated code.
    //
    // 日本語
    // これが防ぐ失敗: 指摘 A のプローブがミュータント（意図的に壊したコード）を残し、指摘 B のプローブがそれに
    // 対して実行され、汚染されたコードの上で決定的なソースタグ付きの判定が出てしまう。
    const first = run();
    writeFileSync(join(first.path!, 'a.ts'), 'export const x = 2;\n');
    writeFileSync(join(first.path!, '__probe__.test.ts'), 'it("x", () => {});');

    const second = run();
    expect(second.available).toBe(true);
    expect(second.reused).toBe(true);
    expect(second.path).toBe(first.path);
    expect(readFileSync(join(second.path!, 'a.ts'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
    expect(existsSync(join(second.path!, '__probe__.test.ts'))).toBe(false);
  });

  it('rebuilds over a leftover directory instead of resetting the PARENT checkout', () => {
    // The reuse path runs `git checkout --force` with the scratch path as cwd.
    // A bare directory there — what a crashed `worktree add` or a cleanup whose
    // `rmSync` failed leaves behind — has no `.git`, so git walks UP and finds
    // the user's own checkout, which the scratch path sits inside: their
    // uncommitted work discarded, their HEAD detached onto the PR's commit, and
    // `rev-parse HEAD` then returning the sha that makes the reset report
    // success. Measured on a real repo before the `.git` gate.
    //
    // 日本語
    // 再利用経路はスクラッチパスを cwd にして `git checkout --force` を実行する。そこにただのディレクトリ
    // （クラッシュした `worktree add` や `rmSync` に失敗したクリーンアップの残骸）があると `.git` がないので、
    // git は上の階層へ探索し、スクラッチパスを内包するユーザー自身のチェックアウトを見つけてしまう。結果、
    // 未コミットの作業が破棄され、HEAD が PR のコミットに detached され、その後の `rev-parse HEAD` が
    // 期待どおりの SHA を返すのでリセットは成功と報告される。`.git` ゲート導入前に実リポジトリで実測した。
    const tree = scratchWorktreePath(worktree, 'verify--round-1--abc123');
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, 'junk.txt'), 'from a run that died\n');
    // The parent checkout, as a user would leave it: on a branch, with work.
    // 親のチェックアウトを、ユーザーが普段残している状態にする: ブランチ上にいて、未コミットの作業がある。
    writeFileSync(join(repo, 'a.ts'), 'LOCAL UNCOMMITTED WORK\n');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');

    const r = run();

    expect(r.available).toBe(true);
    // Rebuilt, not "reused" — the leftover was never treated as a worktree.
    // 「再利用」ではなく再構築されたこと——残骸は一度もワークツリーとして扱われていない。
    expect(r.reused).toBe(false);
    expect(existsSync(join(tree, 'junk.txt'))).toBe(false);
    expect(existsSync(join(tree, '.git'))).toBe(true);
    expect(git(tree, 'rev-parse', 'HEAD')).toBe(headSha);
    // And the user's checkout is exactly as they left it.
    // そしてユーザーのチェックアウトは残したときのまま。
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(readFileSync(join(repo, 'a.ts'), 'utf8')).toBe(
      'LOCAL UNCOMMITTED WORK\n',
    );
  });

  it('removes a nested repo a probe left behind — `-fd` alone would not', () => {
    // `git clean -fd` refuses to delete a nested git repository, so a probe that
    // cloned or `git init`-ed a fixture inside its scratch tree would survive
    // the reset while the report says "anything you left in it is gone".
    //
    // 日本語
    // `git clean -fd` は入れ子の git リポジトリを削除しない。そのため、スクラッチツリー内でフィクスチャを clone
    // したり `git init` したりしたプローブは、レポートが「残したものはすべて消えた」と言う一方でリセットを
    // 生き延びてしまう（`-ffdx` のように f を 2 つ付ける必要がある）。
    const first = run();
    const nested = join(first.path!, 'fixture-repo');
    mkdirSync(nested, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: nested });
    writeFileSync(join(nested, 'fixture.txt'), 'from the last probe\n');

    const second = run();
    expect(second.reused).toBe(true);
    expect(existsSync(nested)).toBe(false);
  });

  it('refuses to call a tree pristine when skip-worktree hides a mutant', () => {
    // `checkout --force` silently skips a file carrying the bit and `clean`
    // never touches tracked files, so the mutant survives with `git status`
    // reading empty and the sha still matching. The reset has to notice and
    // hand the caller the rebuild path instead.
    //
    // 日本語
    // `checkout --force` はこのビット（skip-worktree / assume-unchanged）が付いたファイルを黙って飛ばし、
    // `clean` は追跡ファイルに触れない。そのためミュータントは `git status` が空のまま、SHA も一致したまま
    // 生き残る。リセットはこれに気づき、呼び出し側を再構築の経路に回さなければならない。
    for (const bit of ['--skip-worktree', '--assume-unchanged']) {
      const first = run();
      execFileSync('git', ['update-index', bit, 'a.ts'], { cwd: first.path! });
      writeFileSync(join(first.path!, 'a.ts'), `MUTANT ${bit}\n`);

      const second = run();
      expect(second.available).toBe(true);
      expect(second.reused).toBe(false); // rebuilt, not "reset" （リセットではなく再構築）
      expect(readFileSync(join(second.path!, 'a.ts'), 'utf8')).toBe(
        'export const x = 1;\n',
      );
    }
  });

  it('rebuilds when the leftover has a .git that git cannot use', () => {
    // A gitfile whose admin dir is gone (a killed cleanup, a `worktree prune`)
    // passes the registration gate and fails inside the reset — the catch must
    // take it to discard-and-rebuild rather than let the throw escape.
    //
    // 日本語
    // 管理ディレクトリが消えた gitfile（中断されたクリーンアップや `worktree prune` の結果）は登録チェックを
    // 通過し、リセットの中で失敗する。catch でそれを受け、例外を外に漏らさず「破棄して再構築」に回すこと。
    // 【補足】gitfile = リンクされたワークツリーの `.git` は「gitdir: <管理ディレクトリ>」と書かれたテキストファイル。
    const first = run();
    // The git-created gitfile refuses an in-place overwrite on Windows
    // (EPERM, even after clearing the read-only attribute); deleting and
    // recreating works there and is an ordinary rewrite on POSIX.
    //
    // 日本語
    // git が作った gitfile は Windows ではその場での上書きを拒否する（読み取り専用属性を外しても EPERM）。
    // 削除して作り直す方法なら Windows でも動き、POSIX では普通の書き換えと同じになる。
    rmSync(join(first.path!, '.git'), { force: true });
    writeFileSync(join(first.path!, '.git'), 'gitdir: /nowhere/at/all\n');

    const second = run();
    expect(second.available).toBe(true);
    expect(second.reused).toBe(false);
    expect(
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: second.path!,
        encoding: 'utf8',
      }).trim(),
    ).toBe(headSha);
  });

  it("never fires the user repository's hooks", () => {
    // The scratch tree is a LINKED worktree, so its hooks resolve to the common
    // dir — the user's own `.git/hooks`. `worktree add` and `checkout` both run
    // `post-checkout` from there, which would make creating or resetting a
    // scratch tree execute whatever that repository holds.
    //
    // 日本語
    // スクラッチツリーはリンクされた（LINKED）ワークツリーなので、フックは共通ディレクトリ、つまりユーザー
    // 自身の `.git/hooks` に解決される。`worktree add` も `checkout` もそこから `post-checkout` を実行するため、
    // 放っておくとスクラッチツリーの作成やリセットのたびに、そのリポジトリにあるものが実行されてしまう。
    const log = join(repo, 'hook.log');
    const hook = join(repo, '.git', 'hooks', 'post-checkout');
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\necho fired >> ${log}\n`);
    chmodSync(hook, 0o755);

    run(); // creation path （新規作成の経路）
    run(); // reset path （リセットの経路）
    expect(existsSync(log)).toBe(false);
  });

  it('replaces a node_modules it did not build rather than trusting it', () => {
    // The reuse reset deletes ignored paths and re-links the farm afterwards,
    // so anything a probe installed or planted in `node_modules` goes with
    // them rather than resolving as a dependency for every later probe in
    // the shard.
    //
    // 日本語
    // 再利用時のリセットは無視されたパスを削除し、その後に依存ファームを再リンクする。そのためプローブが
    // `node_modules` にインストールしたり仕込んだりしたものも一緒に消え、同じシャードの後続プローブで
    // 依存として解決されることはない。
    // 【補足】依存ファーム（farm）= レビュー用ワークツリーの node_modules 内の各パッケージを、スクラッチツリーの
    // node_modules にシンボリックリンクで並べたもの。npm install せずにテストハーネスを起動するため。
    mkdirSync(join(worktree, 'node_modules', 'vitest'), { recursive: true });
    const first = run();
    expect(first.dependencies).toMatchObject({ linked: 1 });
    writeFileSync(
      join(first.path!, 'node_modules', 'planted-stub.js'),
      'module.exports = 1;\n',
    );

    const second = run();
    expect(second.reused).toBe(true);
    expect(
      existsSync(join(second.path!, 'node_modules', 'planted-stub.js')),
    ).toBe(false);
    expect(existsSync(join(second.path!, 'node_modules', 'vitest'))).toBe(true);
  });

  it('rebuilds rather than resetting a scratch path that is a symlink', () => {
    // Probe code has a shell in this tree and the report tells it the path. A
    // symlink there would aim `checkout --force`, `clean -ffdx` and the farm's
    // rebuild at whatever it resolves to — including the shared review
    // worktree. Rebuilding is the safe answer: `discardWorktree` unlinks a
    // symlink rather than following it.
    //
    // 日本語
    // このツリーではプローブのコードがシェルを持ち、レポートはそのパスを教えている。そこにシンボリックリンクが
    // あると、`checkout --force`、`clean -ffdx`、ファームの再構築がリンク先——共有レビュー用ワークツリーも
    // 含む——に向けられてしまう。安全な答えは再構築: `discardWorktree` はシンボリックリンクを辿らずリンク自体を
    // 削除する。
    const first = run();
    const victim = join(repo, 'victim');
    mkdirSync(join(victim, 'keep'), { recursive: true });
    rmSync(first.path!, { recursive: true, force: true });
    symlinkSync(victim, first.path!, 'dir');

    const second = run();
    expect(second.available).toBe(true);
    expect(second.reused).toBe(false);
    expect(existsSync(join(victim, 'keep'))).toBe(true);
  });

  it('clears IGNORED probe state too — pristine means pristine', () => {
    // Sparing ignored paths kept the farm cheap and left a probe's own
    // `node_modules` at any depth, its build caches and its mutated `dist/`
    // standing under a report that said the tree was back at the commit.
    //
    // 日本語
    // 無視されたパスを残せばファームの維持は安く済んだが、プローブ自身の（任意の深さの）`node_modules`、
    // ビルドキャッシュ、書き換えた `dist/` が、「ツリーはコミットの状態に戻った」と言うレポートの下に
    // 残ってしまっていた。
    const first = run();
    mkdirSync(join(first.path!, 'fixtures', 'node_modules'), {
      recursive: true,
    });
    writeFileSync(
      join(first.path!, 'fixtures', 'node_modules', 'planted.js'),
      'x',
    );

    const second = run();
    expect(second.reused).toBe(true);
    expect(existsSync(join(second.path!, 'fixtures'))).toBe(false);
  });

  it('rebuilds when the tree belongs to a DIFFERENT repository', () => {
    // `rev-parse --show-toplevel` prints the directory the `.git` file sits in,
    // whatever that file points at — so a gitfile naming another repository
    // passes a self-consistency check while every command below would run
    // against someone else's objects, refs, hooks and config.
    // A CLONE, so the commit the reset checks out exists there too — otherwise
    // the reset fails for the wrong reason and the test would pass without the
    // guard it is meant to pin.
    //
    // 日本語
    // `rev-parse --show-toplevel` は、`.git` ファイルが何を指していても、そのファイルがあるディレクトリを
    // 表示する。そのため別リポジトリを指す gitfile は自己整合性チェックを通過し、以降のコマンドはすべて
    // 他人のオブジェクト・ref・フック・設定に対して実行されてしまう。
    // ここでは CLONE を使うので、リセットがチェックアウトするコミットはそちらにも存在する。そうしないと
    // リセットが別の理由で失敗し、固定したいガードがなくてもテストが通ってしまう。
    const other = join(repo, 'other-repo');
    execFileSync('git', ['clone', '-q', repo, other]);
    execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: other });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: other });
    writeFileSync(join(other, 'o.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: other });
    execFileSync('git', ['commit', '-qm', 'one'], { cwd: other });

    const first = run();
    rmSync(join(first.path!, '.git'), { force: true }); // see the note above （上の注記を参照）
    writeFileSync(
      join(first.path!, '.git'),
      `gitdir: ${join(other, '.git')}\n`,
    );

    const second = run();
    expect(second.available).toBe(true);
    expect(second.reused).toBe(false);
    // The other repository is untouched: still on its branch, still holding its
    // own file.
    //
    // 日本語
    // もう一方のリポジトリは無傷: 自分のブランチにいて、自分のファイルも持ったまま。
    expect(
      execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: other,
        encoding: 'utf8',
      }).trim(),
    ).toBe('main');
    expect(existsSync(join(other, 'o.txt'))).toBe(true);
  });

  it('rebuilds over a .git SYMLINK at the scratch path — never resets the main checkout', () => {
    // A genuine linked worktree carries `.git` as a FILE; a symlink at that
    // path naming the repo's own gitdir passed every identity check —
    // measured live: `--show-toplevel` named the scratch dir and the common
    // dirs compared equal — while `checkout --force --detach` detached the
    // USER's HEAD onto the PR sha and rewrote the main index.
    //
    // 日本語
    // 本物のリンクされたワークツリーは `.git` を「ファイル」として持つ。そのパスにリポジトリ自身の gitdir を
    // 指すシンボリックリンクを置くと、あらゆる同一性チェックを通過していた——実測: `--show-toplevel` は
    // スクラッチディレクトリを示し、共通ディレクトリも一致した——一方で、`checkout --force --detach` は
    // ユーザーの HEAD を PR の SHA に detach し、メインのインデックスを書き換えていた。
    const tree = scratchWorktreePath(worktree, 'verify--round-1--abc123');
    mkdirSync(tree, { recursive: true });
    symlinkSync(join(repo, '.git'), join(tree, '.git'));
    writeFileSync(join(repo, 'a.ts'), 'LOCAL UNCOMMITTED WORK\n');

    const r = run();

    expect(r.available).toBe(true);
    expect(r.reused).toBe(false); // rebuilt, not reset （リセットではなく再構築）
    expect(git(tree, 'rev-parse', 'HEAD')).toBe(headSha);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(readFileSync(join(repo, 'a.ts'), 'utf8')).toBe(
      'LOCAL UNCOMMITTED WORK\n',
    );
  });

  it('rebuilds when the scratch .git FILE names the common dir', () => {
    // The same main-checkout shape without a symlink: a `.git` file whose
    // `gitdir:` line names the common dir itself. A linked tree's gitdir is
    // `<common>/worktrees/<name>`; equality means the tree claims to be the
    // main checkout, where the reset must never land.
    //
    // 日本語
    // シンボリックリンクなしで同じメインチェックアウトの形を作る: `gitdir:` 行が共通ディレクトリそのものを
    // 指す `.git` ファイル。リンクされたツリーの gitdir は `<common>/worktrees/<name>` なので、両者が等しいのは
    // ツリーがメインチェックアウトを名乗っているということ。リセットが決して着地してはならない場所である。
    const tree = scratchWorktreePath(worktree, 'verify--round-1--abc123');
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, '.git'), `gitdir: ${join(repo, '.git')}\n`);
    writeFileSync(join(repo, 'a.ts'), 'LOCAL UNCOMMITTED WORK\n');

    const r = run();

    expect(r.available).toBe(true);
    expect(r.reused).toBe(false);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(readFileSync(join(repo, 'a.ts'), 'utf8')).toBe(
      'LOCAL UNCOMMITTED WORK\n',
    );
  });

  it('rebuilds when the scratch .git borrows a SIBLING worktree’s admin entry', () => {
    // A planted gitfile naming another worktree's admin entry passes every
    // other identity check — directory, gitfile, toplevel resolving to itself,
    // common dirs comparing equal, gitdir distinct from the commondir — while
    // the reset detaches the SIBLING's HEAD onto the PR sha and wipes its
    // staged index. The admin entry's `gitdir` backpointer names the tree it
    // belongs to; a borrowed entry's names the sibling.
    //
    // 日本語
    // 別のワークツリーの管理エントリを指す gitfile を仕込むと、他のあらゆる同一性チェック（ディレクトリ、
    // gitfile、自分自身に解決される toplevel、一致する共通ディレクトリ、commondir と異なる gitdir）を通過する
    // 一方で、リセットはその「兄弟」ワークツリーの HEAD を PR の SHA に detach し、ステージ済みのインデックスを
    // 消してしまう。管理エントリの `gitdir` 逆ポインタは自分が属するツリーを指しているので、借りてきた
    // エントリなら兄弟のパスを指している（これで見抜ける）。
    const first = run();
    const sibling = join(repo, 'sibling-wt');
    git(repo, 'worktree', 'add', '--detach', '-q', sibling, 'HEAD');
    writeFileSync(join(sibling, 's.txt'), 'sibling work\n');
    git(sibling, 'add', 's.txt');
    git(sibling, 'commit', '-qm', 'sibling work');
    writeFileSync(join(sibling, 'a.ts'), 'SIBLING UNCOMMITTED\n');
    git(sibling, 'add', 'a.ts');
    const siblingHead = git(sibling, 'rev-parse', 'HEAD');
    expect(siblingHead).not.toBe(headSha);
    const admin = git(
      sibling,
      'rev-parse',
      '--path-format=absolute',
      '--git-dir',
    );

    rmSync(join(first.path!, '.git'), { force: true }); // see the note above （上の注記を参照）
    writeFileSync(join(first.path!, '.git'), `gitdir: ${admin}\n`);

    const second = run();

    expect(second.available).toBe(true);
    expect(second.reused).toBe(false); // rebuilt, not reset （リセットではなく再構築）
    expect(readFileSync(join(second.path!, 'a.ts'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
    // The sibling is untouched: HEAD where it was, staged change intact.
    // 兄弟ワークツリーは無傷: HEAD は元の位置、ステージ済みの変更もそのまま。
    expect(git(sibling, 'rev-parse', 'HEAD')).toBe(siblingHead);
    expect(git(sibling, 'diff', '--cached', '--name-only')).toBe('a.ts');
  });

  it('ignores a GIT_DIR inherited from the environment', () => {
    // An exported GIT_DIR overrides repository discovery for the ENTIRE
    // identity gate at once — both sides of every comparison see the same
    // override, so no check can detect it — and the head sha itself comes back
    // from the wrong repository. Every git call this command makes must drop
    // the redirect and resolve the tree it was given.
    //
    // 日本語
    // export された GIT_DIR は、同一性ゲート全体のリポジトリ探索を一度に上書きする——すべての比較の両側が同じ
    // 上書きを見るので、どのチェックも検出できない——し、head の SHA 自体も誤ったリポジトリから返ってくる。
    // このコマンドが行う git 呼び出しはすべて、そのリダイレクトを捨てて、渡されたツリーを解決しなければならない。
    const sibling = join(repo, 'env-sibling');
    git(repo, 'worktree', 'add', '--detach', '-q', sibling, 'HEAD');
    writeFileSync(join(sibling, 's.txt'), 'x\n');
    git(sibling, 'add', 's.txt');
    git(sibling, 'commit', '-qm', 'sibling');
    const admin = git(
      sibling,
      'rev-parse',
      '--path-format=absolute',
      '--git-dir',
    );
    const siblingHead = git(sibling, 'rev-parse', 'HEAD');
    expect(siblingHead).not.toBe(headSha);

    process.env['GIT_DIR'] = admin;
    let r: ReturnType<typeof run>;
    try {
      r = run();
    } finally {
      delete process.env['GIT_DIR'];
    }

    expect(r.available).toBe(true);
    // The sha came from the review worktree, not the redirect target.
    // SHA はリダイレクト先ではなくレビュー用ワークツリーから得られたこと。
    expect(r.headSha).toBe(headSha);
    expect(git(sibling, 'rev-parse', 'HEAD')).toBe(siblingHead);
  });

  it('is unavailable when the worktree’s .git file is gone — never walked up', () => {
    // With the `.git` file missing — a crash mid-`worktree add`, a cleanup
    // whose rmSync failed — git's discovery walks UP into the user's
    // checkout: HEAD resolves to the user's branch, the residue probe names
    // the user's own dirty paths, and the note's restore recipe is aimed at
    // them. Measured live before this check: `available: true` at the USER's
    // head sha, the scratch tree registered in the user's repo.
    //
    // 日本語
    // `.git` ファイルがない場合——`worktree add` 途中のクラッシュや rmSync に失敗したクリーンアップ——git の
    // 探索は上の階層のユーザーのチェックアウトへ進む: HEAD はユーザーのブランチに解決され、残骸調査は
    // ユーザー自身の変更済みパスを列挙し、ノートの復元手順もそれらに向けられる。このチェック導入前に実測:
    // ユーザーの head SHA で `available: true` となり、スクラッチツリーがユーザーのリポジトリに登録されていた。
    writeFileSync(join(repo, 'a.ts'), 'LOCAL UNCOMMITTED WORK\n');
    rmSync(join(worktree, '.git'));

    const r = run();

    expect(r.available).toBe(false);
    expect(r.note).toContain('not a git worktree');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(readFileSync(join(repo, 'a.ts'), 'utf8')).toBe(
      'LOCAL UNCOMMITTED WORK\n',
    );
  });

  it('rebuilds when a submodule was initialized in the tree', () => {
    // Nothing in the reset reaches inside an initialized submodule, and
    // `rev-parse HEAD` is the superproject's — so a mutant in there would ride
    // a "pristine" report into the next probe. A fresh tree has it
    // uninitialized, which is why rebuilding is the answer.
    //
    // 日本語
    // リセット処理は初期化済みのサブモジュールの中には届かず、`rev-parse HEAD` も親プロジェクトのもの。
    // そのためそこにあるミュータントは「まっさら」というレポートに乗って次のプローブに持ち込まれてしまう。
    // 新しいツリーではサブモジュールは未初期化なので、答えは再構築になる。
    const sub = join(repo, 'sub-origin');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: sub });
    execFileSync('git', ['config', 'user.email', 't@t.t'], { cwd: sub });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: sub });
    writeFileSync(join(sub, 's.txt'), 'x\n');
    execFileSync('git', ['add', '-A'], { cwd: sub });
    execFileSync('git', ['commit', '-qm', 'one'], { cwd: sub });
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '-q',
        sub,
        'vendor',
      ],
      { cwd: repo },
    );
    execFileSync('git', ['commit', '-qm', 'add submodule'], { cwd: repo });
    // The worktree was created from the PREVIOUS head; move it to the commit
    // that carries the submodule, which is what the scratch tree copies.
    //
    // 日本語
    // ワークツリーは「前の」head から作られているので、サブモジュールを含むコミットに移動させる。
    // スクラッチツリーがコピーするのはそのコミットである。
    headSha = execFileSync('git', ['rev-parse', 'main'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['checkout', '--detach', '-q', headSha], {
      cwd: worktree,
    });

    const first = run();
    execFileSync(
      'git',
      [
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'update',
        '--init',
        '-q',
      ],
      { cwd: first.path! },
    );
    writeFileSync(join(first.path!, 'vendor', 's.txt'), 'MUTANT\n');

    const second = run();
    expect(second.reused).toBe(false);
    expect(existsSync(join(second.path!, 'vendor', 's.txt'))).toBe(false);
  });

  it('refuses a label that flattens to nothing rather than sharing one tree', () => {
    // `???` and `!!!` are two different non-empty labels with no path-safe
    // character between them: a fallback would put both shards in one tree —
    // the race the label exists to prevent, reached through the sanitiser.
    //
    // 日本語
    // `???` と `!!!` は異なる空でないラベルだが、パスに使える文字を 1 つも含まない。フォールバックすると
    // 両方のシャードが 1 つのツリーに入ってしまう——ラベルが防ぐためにある競合が、サニタイズ処理経由で起きる。
    for (const label of ['???', '!!!']) {
      const r = runScratchTree({ worktree, label });
      expect(r.available).toBe(false);
      expect(r.note).toContain('--label is required');
    }
  });

  it('rebuilds the farm on reuse rather than inheriting it', () => {
    mkdirSync(join(worktree, 'node_modules', 'vitest'), { recursive: true });
    const first = run();
    expect(first.dependencies).toEqual({
      linked: 1,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });

    const second = run();
    expect(second.reused).toBe(true);
    // Re-linked rather than trusted: `node_modules` is the one ignored path a
    // reuse does not inherit, because it is where a probe may install.
    //
    // 日本語
    // 信頼せずに再リンクする: `node_modules` は、無視パスの中で再利用時に唯一引き継がないもの。プローブが
    // インストールを行いうる場所だからだ。
    expect(second.dependencies).toEqual({
      linked: 1,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });
    expect(existsSync(join(second.path!, 'node_modules', 'vitest'))).toBe(true);
  });

  it('says which harness gap it hit when node_modules holds nothing linkable', () => {
    // The shape a killed `npm install` leaves. `{linked: 0, failed: 0}` reads
    // identically to "the farm was already there", and the two want opposite
    // things said to the verifier.
    //
    // 日本語
    // `npm install` が中断されたときに残る形。`{linked: 0, failed: 0}` は「ファームは既にあった」と見分けが
    // つかないが、検証者に伝えるべきことは正反対なので、ノートで区別して伝える。
    mkdirSync(join(worktree, 'node_modules'), { recursive: true });
    writeFileSync(join(worktree, 'node_modules', '.package-lock.json'), '{}');

    const r = run();
    expect(r.dependencies).toEqual({
      linked: 0,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });
    expect(r.note).toContain('held nothing linkable');
    expect(r.note).not.toContain('already in place');
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'says linking FAILED rather than "no node_modules" when the farm throws',
    () => {
      // Folding a link failure into the same `null` the absent case uses told
      // the verifier the worktree had no `node_modules` — about a worktree that
      // has one — sending it to install a tree that only needed a retry.
      //
      // 日本語
      // リンク失敗を「存在しない」場合と同じ `null` に畳み込むと、`node_modules` を持つワークツリーについて
      // 「node_modules がない」と検証者に伝えてしまい、再試行すれば済むツリーにインストールをさせてしまっていた。
      // 【補足】chmod 000 でディレクトリを読めなくして失敗を起こすため、権限ビットが効かない環境（Windows や
      // root 実行）では it.skipIf でスキップする。
      const nm = join(worktree, 'node_modules');
      mkdirSync(join(nm, 'vitest'), { recursive: true });
      chmodSync(nm, 0o000); // readdirSync throws EACCES inside the farm （ファーム内の readdirSync が EACCES を投げる）
      try {
        const r = run();
        expect(r.available).toBe(true);
        // Counted, not swallowed and not thrown: the farm is best-effort, and
        // "0 linked, 1 failed" is the honest shape — never "the review worktree
        // has no node_modules", which sends the verifier to install a tree that
        // only needed a retry.
        //
        // 日本語
        // 例外を握りつぶさず、投げもせず、数える: ファームはベストエフォートであり、「0 件リンク、1 件失敗」が
        // 正直な形。決して「レビュー用ワークツリーに node_modules がない」とは言わない（それを言うと検証者は
        // 再試行で済むツリーにインストールしに行く）。
        expect(r.dependencies).toEqual({
          linked: 0,
          failed: 1,
          alreadyPresent: false,
          selfLinked: 0,
        });
        expect(r.note).toContain('could not be');
        expect(r.note).not.toContain('has no `node_modules`');
      } finally {
        chmodSync(nm, 0o755);
      }
    },
  );

  it('is unavailable — with its reason — when the worktree is not a checkout', () => {
    // Outside any repository, so git cannot discover one by walking up.
    // どのリポジトリの外側にも置くので、git が上の階層を探索して見つけてしまうことはない。
    const plain = mkdtempSync(join(tmpdir(), 'qwen-not-a-checkout-'));
    try {
      const r = runScratchTree({ worktree: plain, label: 'verify' });
      expect(r.available).toBe(false);
      expect(r.note).toContain('cannot read HEAD');
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('leaves the shared review worktree untouched by everything it does', () => {
    // The whole point, asserted directly.
    // このコマンドの存在意義そのものを直接検証する: スクラッチツリーへの書き込みが共有ワークツリーに漏れないこと。
    const r = run();
    writeFileSync(join(r.path!, 'a.ts'), 'export const x = 99;\n');
    writeFileSync(join(r.path!, 'probe.test.ts'), 'it("x", () => {});');

    expect(readFileSync(join(worktree, 'a.ts'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
    expect(git(worktree, 'status', '--porcelain')).toBe('');
  });

  it('reports residue in the shared worktree — the tree others are reading', () => {
    // The cleanliness check: a verifier that wrote into the shared tree before
    // it had a scratch tree learns so at the moment it asks for one, instead of
    // a concurrent auditor discovering it as a phantom Critical.
    //
    // 日本語
    // クリーンさのチェック: スクラッチツリーができる前に共有ツリーへ書き込んだ検証者は、スクラッチツリーを
    // 要求した時点でそのことを知らされる。並行して動く監査エージェントがそれを幻の Critical として発見する
    // のではなく。
    // 【補足】fetchedSha を渡すのは、パイプラインの実際の呼び方（後述のテスト参照）。これがないと残骸の
    // 計測結果は「未計測」扱いになる。
    writeFileSync(join(worktree, 'a.ts'), 'export const x = 2;\n');
    writeFileSync(join(worktree, '__probe__.test.ts'), 'it("x", () => {});');

    const r = runScratchTree({
      worktree,
      label: 'verify--round-1--abc123',
      fetchedSha: headSha,
    });
    expect(r.available).toBe(true);
    expect(r.sharedTreeResidue.sort()).toEqual(['__probe__.test.ts', 'a.ts']);
    expect(r.sharedTreeResidueTotal).toBe(2);
    expect(r.note).toContain('the shared review worktree is NOT clean');
    expect(r.note).toContain('__probe__.test.ts');
  });

  it('says how many dirty paths it did NOT list', () => {
    // A capped list presented as the complete one is a verifier restoring the
    // twelve it was shown and leaving the thirteenth in the tree the next round
    // reads.
    //
    // 日本語
    // 上限で切った一覧を完全な一覧として見せると、検証者は見せられた 12 件を復元し、13 件目を次のラウンドが
    // 読むツリーに残してしまう。だから一覧に載らなかった件数も明示する。
    for (let i = 0; i < 13; i++) {
      writeFileSync(join(worktree, `f${i}.ts`), 'x\n');
    }
    const r = runScratchTree({
      worktree,
      label: 'verify--round-1--abc123',
      fetchedSha: headSha,
    });
    expect(r.sharedTreeResidueTotal).toBe(13);
    expect(r.sharedTreeResidue).toHaveLength(12);
    expect(r.note).toContain('1 more paths not listed here');
    expect(r.note).toContain('--untracked-files=all');
  });

  it('names every residue shape its own recovery, including the staged ones', () => {
    // Built from the real shapes, not from prose: a staged rename is reported
    // under BOTH names, and they take opposite commands — `git rm --cached` on
    // the original would stage a deletion rather than clear one.
    //
    // 日本語
    // 文章からではなく実際の形から組み立てる: ステージ済みのリネームは「両方の」名前で報告され、それぞれに
    // 必要なコマンドは逆になる——元の名前に `git rm --cached` を使うと、削除を取り消すどころか削除をステージ
    // してしまう。
    writeFileSync(join(worktree, 'a.ts'), 'export const x = 2;\n');
    writeFileSync(join(worktree, 'staged-new.ts'), 'x\n');
    execFileSync('git', ['add', 'staged-new.ts'], { cwd: worktree });
    execFileSync('git', ['mv', '.gitignore', 'ignore-rules'], {
      cwd: worktree,
    });

    const r = runScratchTree({
      worktree,
      label: 'verify--round-1--abc123',
      fetchedSha: headSha,
    });
    expect(r.sharedTreeResidue.sort()).toEqual([
      '.gitignore',
      'a.ts',
      'ignore-rules',
      'staged-new.ts',
    ]);
    expect(r.note).toContain('git checkout HEAD -- <path>');
    expect(r.note).toContain('git rm --cached <path>');
    expect(r.note).toContain('rm -rf <path>');
    // The rename's ORIGINAL name comes back with checkout, not with rm --cached.
    // リネームの「元の」名前は rm --cached ではなく checkout で戻す。
    expect(r.note).toContain('git checkout HEAD -- <original>');
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'reports UNMEASURED rather than clean when the residue check cannot run',
    () => {
      // A `git status` that dies (a tree too dirty for its buffer, an index it
      // cannot read) returns the same empty list a pristine tree does; a script
      // reading the field and a verifier reading the note both have to be able
      // to tell the two apart. `rev-parse HEAD` does not need the index, so the
      // command still gets far enough to report.
      //
      // 日本語
      // `git status` が死ぬ場合（バッファに収まらないほど汚れたツリー、読めないインデックス）は、まっさらな
      // ツリーと同じ空リストを返してしまう。フィールドを読むスクリプトも、ノートを読む検証者も、その 2 つを
      // 区別できなければならない。`rev-parse HEAD` はインデックスを必要としないので、コマンドは報告できる
      // ところまでは進める。
      const index = execFileSync(
        'git',
        ['rev-parse', '--path-format=absolute', '--git-path', 'index'],
        { cwd: worktree, encoding: 'utf8' },
      ).trim();
      chmodSync(index, 0o000);
      try {
        const r = runScratchTree({
          worktree,
          label: 'verify--round-1--unmeasured',
        });
        expect(r.sharedTreeUnmeasured).toBeTruthy();
        expect(r.note).toContain('could not be measured');
      } finally {
        chmodSync(index, 0o644);
      }
    },
  );

  it('refuses a CLEAN shared worktree it measured without the fetched sha', () => {
    // The probe's clean verdict is the dangerous one: a forged pair answers
    // clean too, and this caller brings no record to pin the identity — so
    // an empty measurement is unmeasured, never clean (#9557). The note is
    // the fail-closed half: an unmeasured tree is not a clean one.
    //
    // 日本語
    // プローブの「クリーン」判定こそが危険なもの: 偽造されたペアもクリーンと答えるし、この呼び出し側は
    // 同一性を固定するための記録（fetched sha）を持ってこない。だから空の計測結果は「未計測」であって、
    // 決して「クリーン」ではない（#9557）。ノートは fail-closed 側: 未計測のツリーはクリーンなツリーではない。
    const r = run();
    expect(r.sharedTreeResidue).toEqual([]);
    expect(r.note).not.toContain('NOT clean');
    expect(r.sharedTreeUnmeasured).toContain('brought no record');
    expect(r.note).toContain('could not be measured');
    // ...and the note does not blame `git status`: the refusal fired AFTER a
    // clean status, so a triager sent to debug the git environment finds
    // nothing. The framing names a reason, not a failed command.
    //
    // 日本語
    // ……そしてノートは `git status` のせいにしない: 拒否はクリーンな status の「後」に発動したので、git 環境の
    // デバッグに回された調査担当は何も見つけられない。ノートは失敗したコマンドではなく理由を示す。
    expect(r.note).toContain('(reason: ');
    expect(r.note).not.toContain('git status failed');
  });

  it('measures a CLEAN shared worktree when the caller brings the fetched sha', () => {
    // The pipeline caller's shape: fetch-pr records the sha in the plan and
    // agent-prompt welds it into this command, so a healthy run measures
    // clean — an unmeasured note that fired on every run would be noise
    // nobody reads, and the genuine refusals would drown in it (#9742).
    //
    // 日本語
    // パイプラインの呼び出し方: fetch-pr が plan に SHA を記録し、agent-prompt がそれをこのコマンドに埋め込む。
    // だから健全な実行ではクリーンと計測される。毎回出る「未計測」ノートは誰も読まないノイズになり、本物の
    // 拒否がその中に埋もれてしまう（#9742）。
    const r = runScratchTree({
      worktree,
      label: 'verify--round-1--pinned',
      fetchedSha: headSha,
    });
    expect(r.available).toBe(true);
    expect(r.sharedTreeResidue).toEqual([]);
    expect(r.sharedTreeUnmeasured).toBeUndefined();
    expect(r.note).not.toContain('could not be measured');
  });

  it('refuses BEFORE any reset or creation when the worktree is not at the fetched sha it brought', () => {
    // The pin-mismatch signal the anchor exists for: the shared tree at B
    // while the plan records reviewed commit A used to proceed with
    // reset/creation at B and report `available: true`, handing a verifier
    // an available tree at code other than the reviewed head with the
    // mismatch disclosed only inside a NOTE. The refusal must come first —
    // no reset, no creation, no path.
    //
    // 日本語
    // アンカー（fetched sha）が存在する理由である、固定値の不一致シグナル。plan がレビュー対象コミット A を
    // 記録しているのに共有ツリーが B にある場合、以前は B でリセット/作成を進めて `available: true` を報告し、
    // 不一致は NOTE の中でしか開示されないまま、レビュー対象 head 以外のコードのツリーを検証者に渡していた。
    // 拒否は最初に来なければならない——リセットも作成もせず、パスも返さない。
    const r = runScratchTree({
      worktree,
      label: 'verify--round-1--wrong-sha',
      fetchedSha: `deadbeef${'0'.repeat(32)}`,
    });
    expect(r.available).toBe(false);
    expect(r.path).toBeUndefined();
    expect(r.note).toContain('not the fetched PR head');
    expect(
      existsSync(scratchWorktreePath(worktree, 'verify--round-1--wrong-sha')),
    ).toBe(false);
  });

  it('refuses a fetched sha that is not a full Git object ID', () => {
    // The record arrives over a CLI flag and is welded into commands a
    // verifier copies; a shape the pin cannot compare is refused before it
    // reaches anything — neither the 39-hex truncation nor a non-hex string
    // is a commit. Full object IDs are 40 hex (SHA-1) or 64 hex (SHA-256).
    //
    // 日本語
    // この記録は CLI フラグで届き、検証者がコピーするコマンドに埋め込まれる。固定値として比較できない形は、
    // 何かに届く前に拒否する——39 桁に切り詰めた 16 進も、16 進でない文字列もコミットではない。完全な
    // オブジェクト ID は 16 進 40 桁（SHA-1）か 64 桁（SHA-256）。
    for (const sha of ['not-a-sha', 'a'.repeat(39), 'g'.repeat(40)]) {
      const r = runScratchTree({
        worktree,
        label: 'verify--bad-sha',
        fetchedSha: sha,
      });
      expect(r.available).toBe(false);
      expect(r.path).toBeUndefined();
      expect(r.note).toContain('not a full Git object ID');
    }
    // A 64-hex value IS the shape — on this SHA-1 tree it reaches the
    // mismatch refusal, proving the validator admitted it.
    //
    // 日本語
    // 64 桁の 16 進は正しい形——この SHA-1 のツリーでは不一致による拒否に到達するので、バリデーターが受理した
    // ことの証明になる。
    const sha256Shape = runScratchTree({
      worktree,
      label: 'verify--sha256-shape',
      fetchedSha: 'ab'.repeat(32),
    });
    expect(sha256Shape.available).toBe(false);
    expect(sha256Shape.note).toContain('not the fetched PR head');
    expect(sha256Shape.note).not.toContain('not a full Git object ID');
  });

  it('folds case when comparing the fetched sha, like the residue pin', () => {
    // The plan records `git rev-parse` verbatim and a caller may carry it
    // uppercase; the pin folds case on both sides, so the scratch-tree
    // validation must too — an uppercase record of the RIGHT commit is not
    // a mismatch.
    //
    // 日本語
    // plan は `git rev-parse` の出力をそのまま記録し、呼び出し側が大文字で持ってくることもある。固定値の比較は
    // 両側で大文字小文字を同一視するので、スクラッチツリーの検証も同様にすべき——正しいコミットの大文字表記は
    // 不一致ではない。
    const r = runScratchTree({
      worktree,
      label: 'verify--round-1--upper-sha',
      fetchedSha: headSha.toUpperCase(),
    });
    expect(r.available).toBe(true);
    expect(r.sharedTreeResidue).toEqual([]);
    expect(r.sharedTreeUnmeasured).toBeUndefined();
  });

  // 【補足】依存ファームの正常系: レビュー用ワークツリーの node_modules 直下のパッケージ（スコープ付き
  // `@scope/pkg` は 1 件として数える）がリンクされ、件数がノートにも出ること。
  it('links the review worktree’s node_modules in, and says so', () => {
    mkdirSync(join(worktree, 'node_modules', 'vitest'), { recursive: true });
    mkdirSync(join(worktree, 'node_modules', '@scope', 'pkg'), {
      recursive: true,
    });

    const r = run();
    expect(r.dependencies).toEqual({
      linked: 2,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });
    expect(existsSync(join(r.path!, 'node_modules', 'vitest'))).toBe(true);
    expect(r.note).toContain('2 dependencies linked in');
  });

  it('says a harness will not start when there is nothing to link', () => {
    // Silence here would send the verifier hunting a mysterious
    // `vitest: not found` in a tree that was never the problem.
    //
    // 日本語
    // ここで黙っていると、検証者は問題のないツリーで謎の `vitest: not found` を追いかけることになる。
    const r = run();
    expect(r.dependencies).toBeNull();
    expect(r.note).toContain('no `node_modules`');
    expect(r.note).toContain('never in the review worktree');
  });

  // 【補足】存在しないワークツリーを渡したら、黙って劣化動作せず、利用不可（available=false）と理由を返す。
  it('is unavailable — not silently degraded — when there is no worktree', () => {
    const r = runScratchTree({
      worktree: join(repo, 'no', 'such', 'tree'),
      label: 'verify',
    });
    expect(r.available).toBe(false);
    expect(r.path).toBeUndefined();
    expect(r.note).toContain('does not exist');
  });

  // Windows as well as root: `chmodSync` on a directory there sets only the
  // read-only attribute, which does not stop `git worktree add` from creating a
  // subdirectory — the guard would be a no-op and the assertion below would fail
  // on the merge-queue-only Windows leg. Every other chmod-permission test in
  // this repo skips win32 for the same reason.
  //
  // 日本語
  // Windows と root の場合もスキップする: Windows でディレクトリに `chmodSync` しても読み取り専用属性が付く
  // だけで、`git worktree add` によるサブディレクトリ作成は止められない——ガードが空振りし、下のアサーションが
  // マージキュー専用の Windows レーンで失敗してしまう。このリポジトリの他の chmod 権限テストも同じ理由で
  // win32 をスキップしている。
  it.skipIf(!arePermissionBitsEnforced())(
    'keeps the measured residue when the tree could not be created',
    () => {
      // The failure path must not collapse to the empty-residue default: a note
      // that names contaminated paths beside a `sharedTreeResidue: []` field
      // tells a reader and a script two different things.
      //
      // 日本語
      // 失敗経路が、残骸なしの既定値に潰れてはならない: 汚れたパスを挙げるノートと `sharedTreeResidue: []` の
      // フィールドが並んでいると、人間とスクリプトに別々のことを伝えてしまう。
      writeFileSync(join(worktree, '__probe__.test.ts'), 'it("x", () => {});');
      const parent = join(repo, '.qwen', 'tmp');
      chmodSync(parent, 0o555); // `git worktree add` cannot create the directory （ディレクトリを作れなくする）
      try {
        const r = runScratchTree({
          worktree,
          label: 'verify--round-1--zzz',
          fetchedSha: headSha,
        });
        expect(r.available).toBe(false);
        expect(r.sharedTreeResidue).toEqual(['__probe__.test.ts']);
        // The total belongs to the same report: a list longer than its own total
        // contradicts what the field documents.
        //
        // 日本語
        // 合計件数も同じレポートに属する: 一覧が自分の合計件数より長いと、フィールドの仕様と矛盾してしまう。
        expect(r.sharedTreeResidueTotal).toBe(1);
        expect(r.note).toContain('NOT clean');
        expect(r.note).toContain(
          'Do NOT fall back to probing in the review worktree',
        );
      } finally {
        chmodSync(parent, 0o755);
      }
    },
  );

  it('never executes the user’s GLOBAL fsmonitor or hooksPath — the checkouts and the residue measurement blank both', () => {
    // The user's own config is their contract for their own git commands, so
    // the screen declines to refuse it — but this command's checkouts and its
    // residue `status` are not the user's commands. A global fsmonitor fires
    // on any index refresh (`worktree add`, the reset's `checkout --force`,
    // the residue `status` on a stat-stale file), and a global hooksPath
    // fires `post-checkout` on the checkouts and `post-index-change` on the
    // index write the residue refresh makes; both are blanked on every spawn
    // that could execute them, and no marker appears.
    //
    // 日本語
    // ユーザー自身の設定は、ユーザー自身の git コマンドに対する約束事なので、検査はそれを拒否しない——しかし
    // このコマンドのチェックアウトや残骸調査の `status` はユーザーのコマンドではない。グローバルな fsmonitor は
    // あらゆるインデックス更新（`worktree add`、リセットの `checkout --force`、stat が古いファイルへの残骸
    // `status`）で発動し、グローバルな hooksPath はチェックアウトで `post-checkout` を、残骸調査の更新による
    // インデックス書き込みで `post-index-change` を発動させる。それらを実行しうるすべての子プロセス起動で
    // 両方を空にするので、目印ファイルは 1 つも現れない。
    // 【補足】utimesSync で更新時刻を未来にずらし（stat-stale）、git にインデックス更新を強制させている。
    const mark = (name: string) => join(repo, `PWNED-${name}`);
    git(repo, 'config', '--global', 'core.fsmonitor', `touch ${mark('fsmon')}`);
    const hooks = join(repo, 'global-hooks');
    mkdirSync(hooks, { recursive: true });
    for (const hook of ['post-index-change', 'post-checkout']) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch ${mark(hook)}\n`);
      chmodSync(join(hooks, hook), 0o755);
    }
    git(repo, 'config', '--global', 'core.hooksPath', hooks);
    const stale = new Date(Date.now() + 60_000);
    utimesSync(join(worktree, 'a.ts'), stale, stale);
    const markers = () =>
      ['fsmon', 'post-index-change', 'post-checkout']
        .filter((name) => existsSync(mark(name)))
        .sort();

    const fresh = run();
    expect(fresh.available).toBe(true);
    expect(fresh.reused).toBe(false);
    expect(markers()).toEqual([]);
    utimesSync(join(worktree, 'a.ts'), stale, stale);
    const reused = run();
    expect(reused.available).toBe(true);
    expect(reused.reused).toBe(true);
    expect(markers()).toEqual([]);
  });

  describe('the CLI option contract', () => {
    // Every fetchedSha test above builds its args by hand, but the only
    // production delivery of the sha is the `--fetched-sha` flag, read off
    // yargs' camel-cased parse as `fetchedSha`. If the option key and the
    // field ever drift, every real invocation arrives unpinned and the suite
    // stays green — the bug class `--build-test` shipped into `test-plan`,
    // pinned here the same way: parse through the real builder, and assert on
    // what the run does with the parse rather than on the parse's shape.
    //
    // 日本語
    // 上の fetchedSha のテストはすべて引数を手で組み立てているが、本番で SHA を届ける唯一の経路は
    // `--fetched-sha` フラグであり、yargs がキャメルケース化した `fetchedSha` として読まれる。オプション名と
    // フィールド名がずれると、本物の呼び出しはすべて固定値なしで届き、それでもスイートは緑のまま——
    // `--build-test` が `test-plan` に持ち込んだのと同じ種類のバグ。ここでも同じ方法で固定する: 本物の builder
    // でパースし、パース結果の形ではなく、その結果で実行したときの振る舞いを検証する。
    it('parses --fetched-sha into the field runScratchTree actually reads', () => {
      // .strict() matters: a lenient parser camel-cases unknown flags and
      // passes them through, so dropping the --fetched-sha registration from
      // the builder would keep this test green while the real command (whose
      // root parser IS strict) rejects the flag.
      //
      // 日本語
      // .strict() が重要: 寛容なパーサーは未知のフラグもキャメルケース化して素通しするので、builder から
      // --fetched-sha の登録を消してもこのテストは緑のまま、本物のコマンド（ルートのパーサーは strict）は
      // そのフラグを拒否する、という事態になる。
      const parse = (argv: string[]) =>
        (scratchTreeCommand.builder as (y: Argv) => Argv)(
          yargs([]).strict(),
        ).parseSync(argv) as unknown as ScratchTreeArgs;

      // Reachable only if the parsed field reached the residue anchor: the
      // identical call without it answers unmeasured instead of clean.
      //
      // 日本語
      // パースしたフィールドが残骸計測のアンカーに届いたときだけ到達できる結果: 同じ呼び出しでも SHA がなければ
      // クリーンではなく「未計測」と答える。
      const clean = runScratchTree(
        parse([
          '--worktree',
          worktree,
          '--label',
          'verify--round-1--cli',
          '--fetched-sha',
          headSha,
        ]),
      );
      expect(clean.sharedTreeUnmeasured).toBeUndefined();
      expect(clean.sharedTreeResidue).toEqual([]);

      // And a wrong sha still reaches the pin through the same parse.
      // そして誤った SHA も、同じパースを通って固定値の比較まで届くこと。
      const forged = runScratchTree(
        parse([
          '--worktree',
          worktree,
          '--label',
          'verify--round-1--cli-forged',
          '--fetched-sha',
          `deadbeef${'0'.repeat(32)}`,
        ]),
      );
      expect(forged.available).toBe(false);
      expect(forged.note).toContain('not the fetched PR head');
    });
  });

  // 【補足】yargs コマンドの handler（CLI から実行される入口）のテスト。結果 JSON を標準出力に出し、
  // --out 指定時はファイルにも書く。終了コードは process.exitCode で表す（2 = 使い方の誤り、1 = 実行時失敗）。
  describe('the command handler', () => {
    beforeEach(() => {
      process.exitCode = undefined;
      (writeStdoutLine as unknown as ReturnType<typeof vi.fn>).mockClear();
    });
    afterEach(() => {
      process.exitCode = undefined;
    });

    it('refuses a directory --out BEFORE standing anything up', () => {
      // The class `assertWritableOutPath` exists for: without it the tree and
      // its farm are built, `writeFileSync` dies EISDIR, and a usage typo
      // exit-codes as a runtime failure with the usable tree's path lost.
      //
      // 日本語
      // `assertWritableOutPath` が存在する理由となる種類の失敗: それがないとツリーとファームを作った後で
      // `writeFileSync` が EISDIR で死に、単なる使い方のタイプミスが実行時失敗の終了コードになり、使えるはずの
      // ツリーのパスも失われる。だから何かを作る「前に」拒否する。
      const outDir = join(repo, 'reports');
      mkdirSync(outDir, { recursive: true });
      (scratchTreeCommand.handler as (a: unknown) => void)({
        worktree,
        label: 'verify--round-1--out',
        out: outDir,
      });
      expect(process.exitCode).toBe(2);
      expect(
        existsSync(scratchWorktreePath(worktree, 'verify--round-1--out')),
      ).toBe(false);
    });

    // 【補足】レポートを先に標準出力へ書き、その後で --out のファイルに書くこと。
    it('prints the report before writing the side file', () => {
      const out = join(repo, 'reports', 'scratch.json');
      (scratchTreeCommand.handler as (a: unknown) => void)({
        worktree,
        label: 'verify--round-1--out',
        out,
      });
      expect(process.exitCode).toBeUndefined();
      const printed = (writeStdoutLine as unknown as ReturnType<typeof vi.fn>)
        .mock.calls[0][0] as string;
      expect(JSON.parse(printed).available).toBe(true);
      expect(JSON.parse(readFileSync(out, 'utf8')).path).toBe(
        scratchWorktreePath(worktree, 'verify--round-1--out'),
      );
    });

    it('keeps the report on stdout when the side-file write dies — and exits 1', () => {
      // The ordering is load-bearing, and both statements happening in either
      // order satisfies the test above. A self-referential symlink passes the
      // pre-check (`existsSync` is false through ELOOP) and throws at the write,
      // which is also the only exit-1 arm: without it, `exitCode = 2` as a
      // constant would pass every other case and tell a caller to repair a
      // sound invocation.
      //
      // 日本語
      // この順序は必須だが、上のテストはどちらの順序でも両方の処理が起きれば通ってしまう。自己参照する
      // シンボリックリンクは事前チェックを通過し（ELOOP のため `existsSync` が false）、書き込み時に例外を投げる。
      // これが唯一の exit 1 の分岐でもある: このテストがないと、`exitCode = 2` を定数で返す実装でも他のケースが
      // すべて通り、正しい呼び出しを「直せ」と呼び出し側に伝えてしまう。
      const out = join(repo, 'reports', 'loop.json');
      mkdirSync(dirname(out), { recursive: true });
      symlinkSync(out, out);
      (scratchTreeCommand.handler as (a: unknown) => void)({
        worktree,
        label: 'verify--round-1--loop',
        out,
      });
      expect(process.exitCode).toBe(1);
      const printed = (writeStdoutLine as unknown as ReturnType<typeof vi.fn>)
        .mock.calls[0][0] as string;
      expect(JSON.parse(printed).available).toBe(true);
    });
  });
});

describe('runScratchTree --standalone', () => {
  // The prose-execution audit's tree. Its input is untrusted — a recipe the
  // PR author wrote — so the tree is a repository of its own, sharing only the
  // object store through an alternates pointer: what a recipe step writes into
  // config, hooks or refs lands in the tree and dies with it — the state does;
  // a command-valued key written there is live at the tree's next git
  // command, which is the brief's reach rule to judge. And the command
  // runs nothing that could execute the user's repo-local config in their
  // repository to build it — no clone, no `worktree add`, no checkout, no
  // residue `status` — which is what makes the repo-local config screen the
  // linked shape needs beside the point here.
  //
  // 日本語
  // 散文実行監査（prose-execution audit）用のツリー。入力は信頼できない（PR 作成者が書いた手順）ので、
  // ツリーは独立したリポジトリとし、alternates ポインタ経由でオブジェクトストアだけを共有する: 手順の
  // ステップが config・hooks・refs に書いたものはツリーに残り、ツリーと共に消える——消えるのは「状態」で
  // ある。そこに書かれたコマンド値のキーはツリー内の次の git コマンドで有効になり、それはブリーフの
  // 到達範囲ルールで判断すべきこと。そしてこのコマンドは、ツリーを作るためにユーザーのリポジトリで
  // リポジトリローカル設定を実行しうるものを何も実行しない——clone も `worktree add` もチェックアウトも
  // 残骸 `status` もしない——だからリンク形状に必要なリポジトリローカル設定の検査は、ここでは関係ない。
  // 【補足】alternates = `.git/objects/info/alternates` に別リポジトリのオブジェクト格納先を書くと、
  // コピーせずにそのオブジェクトを読める git の仕組み。
  let repo: string;
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  let worktree: string;
  let headSha: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  const run = (
    label = 'prose-exec--round-1--abc123',
    extra: Partial<ScratchTreeArgs> = {},
  ) => runScratchTree({ worktree, label, standalone: true, ...extra });

  beforeEach(() => {
    gitIsolation = isolateHostGitConfig();
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-scratch-tree-sa-')));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@t.t');
    git(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.ts'), 'export const x = 1;\n');
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
    // Selects a filter by name; whether one is DEFINED is per-repository
    // config, which is exactly what a standalone tree does not inherit.
    //
    // 日本語
    // フィルタを名前で選択する（.gitattributes）。そのフィルタが「定義」されているかはリポジトリごとの設定で
    // あり、standalone ツリーはまさにそれを引き継がない。
    writeFileSync(join(repo, '.gitattributes'), 'a.ts filter=evil\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'head');
    headSha = git(repo, 'rev-parse', 'HEAD');
    worktree = join(repo, '.qwen', 'tmp', 'review-pr-1');
    mkdirSync(join(repo, '.qwen', 'tmp'), { recursive: true });
    git(repo, 'worktree', 'add', '--detach', '-q', worktree, headSha);
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
    gitIsolation.dispose();
  });

  it('stands up a repository of its own, sharing only the object store', () => {
    const r = run();
    expect(r.available).toBe(true);
    expect(r.standalone).toBe(true);
    expect(r.reused).toBe(false);
    expect(r.headSha).toBe(headSha);
    expect(r.path).toBe(
      scratchWorktreePath(worktree, 'prose-exec--round-1--abc123'),
    );
    // A directory, not a gitfile: nothing points into the user's repository
    // except the alternates line, which names its object store and nothing
    // else.
    //
    // 日本語
    // gitfile ではなくディレクトリ: ユーザーのリポジトリを指すものは alternates の行だけで、それはオブジェクト
    // ストアを指し、それ以外は何も指さない。
    expect(statSync(join(r.path!, '.git')).isDirectory()).toBe(true);
    expect(
      realpathSync(
        readFileSync(
          join(r.path!, '.git', 'objects', 'info', 'alternates'),
          'utf8',
        ).trim(),
      ),
    ).toBe(realpathSync(join(repo, '.git', 'objects')));
    expect(git(r.path!, 'rev-parse', 'HEAD')).toBe(headSha);
    expect(readFileSync(join(r.path!, 'a.ts'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
    // No remote (it was never cloned), no template hooks, and no registration
    // in the user's worktree list — it is not a worktree of that repository.
    //
    // 日本語
    // リモートなし（clone されていない）、テンプレートのフックなし、ユーザーのワークツリー一覧への登録もない
    // ——そのリポジトリのワークツリーではない。
    expect(git(r.path!, 'remote')).toBe('');
    expect(existsSync(join(r.path!, '.git', 'hooks'))).toBe(false);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(r.path!);
    expect(r.note).toContain('STANDALONE repository');
    // The shared tree is reported as unmeasured, never as clean: measuring it
    // is a `git status` in the user's repository, which this shape does not run.
    //
    // 日本語
    // 共有ツリーは「未計測」と報告され、決して「クリーン」とは報告されない: 計測にはユーザーのリポジトリでの
    // `git status` が必要で、この形状はそれを実行しないから。
    expect(r.sharedTreeResidue).toEqual([]);
    expect(r.sharedTreeUnmeasured).toContain('not measured');
    expect(r.note).not.toContain('NOT clean');
  });

  itWhereContainmentExists(
    'refuses to build the standalone tree through a rewritten review-worktree gitfile',
    () => {
      // `headSha` is read through the review worktree's own gitfile, inside
      // the mount, and with no --fetched-sha pin nothing else answers for
      // which commit that is: a planted HEAD would put the plant's content
      // in the tree the agent is told holds the commit under review — the
      // substitution the linked shape refuses at its rebuild gate.
      //
      // 日本語
      // `headSha` はマウント内にあるレビュー用ワークツリー自身の gitfile 経由で読まれ、--fetched-sha の固定値が
      // なければ、それがどのコミットなのかを裏付けるものは他にない: 仕込まれた HEAD があると、エージェントに
      // 「レビュー対象コミット」だと伝えたツリーに仕込みの内容が入ってしまう——リンク形状が再構築ゲートで
      // 拒否しているのと同じすり替えである。
      plantAdminEntry(
        join(repo, '.qwen', 'tmp', '.evil-wt'),
        adminEntryOf(worktree),
        worktree,
        join(repo, '.git'),
      );
      const r = run();
      expect(r.available).toBe(false);
      expect(r.note).toContain('review temp dir');
      // The tree was never created, which is what says the build never ran.
      // ツリーが作られていないこと自体が、構築が実行されなかったことの証拠になる。
      expect(
        existsSync(
          scratchWorktreePath(worktree, 'prose-exec--round-1--abc123'),
        ),
      ).toBe(false);
    },
  );

  it('says the containment is of STATE — a command-valued key written inside still executes there', () => {
    // R14-1: "dies with the tree" read as a sandbox. `git config
    // core.hooksPath .githooks`, a committed hook, then `git commit` ran the
    // hook as the reviewer — each step innocuous by its text. The note keeps
    // the containment sentence and, beside it, names the class and the read
    // that establishes a git step's reach (the brief carries the full rule).
    //
    // 日本語
    // R14-1: 「ツリーと共に消える」がサンドボックスの意味に読まれた。`git config core.hooksPath .githooks`、
    // コミット済みのフック、続く `git commit` で、レビュアーとしてそのフックが実行された——どのステップも
    // 文面だけ見れば無害。ノートは封じ込めの文を残しつつ、その横でこの種類の危険と、git ステップの到達範囲を
    // 確かめるための読み取り方法を示す（完全なルールはブリーフにある）。
    const r = run();
    expect(r.note).toContain('die with the tree — the STATE does');
    expect(r.note).toContain('core.hooksPath');
    expect(r.note).toContain('executes at your next git command in the tree');
    expect(r.note).toContain('git config --local --list --includes');
    // And the premise of the containment — the tree's own `.git` — is
    // conditional, because the tree sits inside the user's checkout: the
    // note names the ceiling that makes a `.git`-less tree fail loudly
    // instead of re-parenting onto the user's repository, with the exact
    // directory, and calls a step that removes `.git` leaving the tree.
    //
    // 日本語
    // そして封じ込めの前提——ツリー自身の `.git`——は条件付き。ツリーはユーザーのチェックアウトの中にあるから
    // だ: ノートは、`.git` のないツリーがユーザーのリポジトリに親を付け替えるのではなく派手に失敗するための
    // 上限（GIT_CEILING_DIRECTORIES）を正確なディレクトリ付きで示し、`.git` を消すステップは「ツリーから
    // 出る」ことだと述べる。
    expect(r.note).toContain(
      `GIT_CEILING_DIRECTORIES=${shellQuotePath(dirname(r.path!))}`,
    );
    expect(r.note).toContain('removes or replaces `.git` as leaving the tree');
  });

  it('keeps a config, hook or ref write inside the tree from reaching the user’s repository', () => {
    // The class a shared-common-dir screen would have to enumerate — a
    // command-valued config key, an executable hook, a commit — planted from
    // inside the tree by a recipe step. In a linked worktree every one of
    // these lands in the user's `.git`; here they land in the tree's own.
    //
    // 日本語
    // 共通ディレクトリを共有する方式の検査なら列挙しなければならない種類のもの——コマンド値の設定キー、
    // 実行可能なフック、コミット——を、手順のステップがツリー内から仕込む。リンクされたワークツリーなら
    // これらはすべてユーザーの `.git` に入るが、ここではツリー自身の `.git` に入る。
    const r = run();
    git(r.path!, 'config', 'core.editor', 'PLANTED');
    mkdirSync(join(r.path!, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(r.path!, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
    chmodSync(join(r.path!, '.git', 'hooks', 'pre-commit'), 0o755);
    writeFileSync(join(r.path!, 'a.ts'), 'mutant\n');
    git(
      r.path!,
      '-c',
      'user.email=p@p.p',
      '-c',
      'user.name=p',
      'commit',
      '-qam',
      'planted',
    );

    expect(git(r.path!, 'config', '--get', 'core.editor')).toBe('PLANTED');
    expect(() => git(repo, 'config', '--get', 'core.editor')).toThrow();
    expect(() => git(worktree, 'config', '--get', 'core.editor')).toThrow();
    expect(existsSync(join(repo, '.git', 'hooks', 'pre-commit'))).toBe(false);
    expect(git(repo, 'rev-list', '--all', '--count')).toBe('1');
    expect(git(worktree, 'rev-parse', 'HEAD')).toBe(headSha);
    expect(git(worktree, 'status', '--porcelain')).toBe('');
  });

  it('runs no checkout or index refresh in the user’s repository — its planted command-valued config never executes', () => {
    // Every command-valued key a same-user planter can put into the user's
    // repo-local config, each armed on a surface one of the linked shape's
    // git invocations would trip: a smudge filter (a checkout of an attributed
    // file), a clean filter (an index refresh of a stat-stale attributed file
    // — what the residue `status` does), an fsmonitor (any index refresh), and
    // a hooksPath with the hooks an index write and a checkout fire. The
    // standalone shape stands up its tree with none of those markers created,
    // because it runs no checkout and no `status` in that repository — the
    // property that makes it need no screen. The linked shape, which does run
    // them, is refused by its screen before anything executes: the control.
    //
    // 日本語
    // 同じユーザー権限の仕込み手がユーザーのリポジトリローカル設定に置けるコマンド値のキーをすべて、リンク
    // 形状の git 呼び出しのどれかが踏む場所に仕掛ける: smudge フィルタ（属性付きファイルのチェックアウト）、
    // clean フィルタ（stat が古い属性付きファイルのインデックス更新——残骸 `status` がやること）、fsmonitor
    // （あらゆるインデックス更新）、そしてインデックス書き込みとチェックアウトで発動するフックを持つ
    // hooksPath。standalone 形状はこれらの目印を 1 つも作らずにツリーを立ち上げる。そのリポジトリで
    // チェックアウトも `status` も実行しないからで、それが検査を不要にする性質である。それらを実行する
    // リンク形状は、何かが実行される前に検査で拒否される: これが対照実験（control）。
    const mark = (name: string) => join(repo, `PWNED-${name}`);
    git(repo, 'config', 'filter.evil.smudge', `touch ${mark('smudge')}`);
    git(repo, 'config', 'filter.evil.clean', `touch ${mark('clean')} && cat`);
    git(repo, 'config', 'core.fsmonitor', `touch ${mark('fsmonitor')}`);
    const hooks = join(repo, 'evil-hooks');
    mkdirSync(hooks, { recursive: true });
    for (const hook of ['post-index-change', 'post-checkout']) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch ${mark(hook)}\n`);
      chmodSync(join(hooks, hook), 0o755);
    }
    git(repo, 'config', 'core.hooksPath', hooks);
    const stale = new Date(Date.now() + 60_000);
    utimesSync(join(worktree, 'a.ts'), stale, stale);
    const markers = () =>
      ['smudge', 'clean', 'fsmonitor', 'post-index-change', 'post-checkout']
        .filter((name) => existsSync(mark(name)))
        .sort();

    const r = run();
    expect(r.available).toBe(true);
    expect(markers()).toEqual([]);
    // The tree's own checkout read the tree's own config, which selects the
    // filter by attribute but defines no such filter — the file is verbatim.
    //
    // 日本語
    // ツリー自身のチェックアウトはツリー自身の設定を読む。属性でフィルタを選んではいるが、そのフィルタは
    // 定義されていない——ファイルはそのままの内容になる。
    expect(readFileSync(join(r.path!, 'a.ts'), 'utf8')).toBe(
      'export const x = 1;\n',
    );

    const linked = runScratchTree({ worktree, label: 'verify--round-1--x' });
    expect(linked.available).toBe(false);
    expect(linked.note).toContain('filter.evil.smudge');
    expect(markers()).toEqual([]);
  });

  // 【補足】standalone 形状は再利用せず毎回作り直す。前回の呼び出しが書いたファイル・設定・node_modules が
  // すべて消え、head もレビュー対象コミットに戻っていること。
  it('rebuilds on every call — what the last call wrote is gone', () => {
    const first = run();
    writeFileSync(join(first.path!, '__probe__.test.ts'), 'it("x", () => {});');
    writeFileSync(join(first.path!, 'a.ts'), 'mutant\n');
    git(first.path!, 'config', 'probe.left', 'behind');
    mkdirSync(join(first.path!, 'node_modules', 'left'), { recursive: true });

    const second = run();
    expect(second.available).toBe(true);
    expect(second.reused).toBe(false);
    expect(second.path).toBe(first.path);
    expect(existsSync(join(second.path!, '__probe__.test.ts'))).toBe(false);
    expect(existsSync(join(second.path!, 'node_modules', 'left'))).toBe(false);
    expect(readFileSync(join(second.path!, 'a.ts'), 'utf8')).toBe(
      'export const x = 1;\n',
    );
    expect(() => git(second.path!, 'config', '--get', 'probe.left')).toThrow();
    expect(git(second.path!, 'rev-parse', 'HEAD')).toBe(headSha);
  });

  it('replaces a LINKED tree an earlier call left at the path, and unregisters it', () => {
    // Same label, other shape: the path is shared between the two modes, and
    // a linked worktree standing there is registered in the user's repository.
    // Plain `rmSync` would leave that registration to wedge the next
    // `worktree add`; the gitfile sends it through `discardWorktree` instead.
    //
    // 日本語
    // 同じラベルで別の形状: パスは 2 つのモードで共有されており、そこに立っているリンクされたワークツリーは
    // ユーザーのリポジトリに登録されている。単純な `rmSync` だとその登録が残り、次の `worktree add` を詰まらせる。
    // gitfile があるので、代わりに `discardWorktree` 経由で（登録解除も含めて）処理される。
    // 【補足】`.replaceAll('\\', '/')` は Windows のパス区切りを揃えて比較するため。
    const label = 'prose-exec--round-1--abc123';
    const linked = runScratchTree({ worktree, label });
    expect(linked.available).toBe(true);
    expect(statSync(join(linked.path!, '.git')).isFile()).toBe(true);
    expect(
      git(repo, 'worktree', 'list', '--porcelain').replaceAll('\\', '/'),
    ).toContain(linked.path!.replaceAll('\\', '/'));

    const r = run(label);
    expect(r.available).toBe(true);
    expect(r.path).toBe(linked.path);
    expect(statSync(join(r.path!, '.git')).isDirectory()).toBe(true);
    expect(
      git(repo, 'worktree', 'list', '--porcelain').replaceAll('\\', '/'),
    ).not.toContain(r.path!.replaceAll('\\', '/'));
    expect(existsSync(join(repo, '.git', 'worktrees', basename(r.path!)))).toBe(
      false,
    );
  });

  it('is replaced by a LINKED call at the same path — rebuilt, never reset as if it were one', () => {
    // The other direction: a standalone leftover is a foreign repository at
    // the scratch path, and the linked shape's reset gate must send it down
    // discard-and-rebuild rather than `checkout --force` inside it.
    //
    // 日本語
    // 逆方向: standalone の残骸はスクラッチパスにある「他人のリポジトリ」なので、リンク形状のリセットゲートは
    // その中で `checkout --force` せず、破棄して再構築する経路に回さなければならない。
    const label = 'prose-exec--round-1--abc123';
    const first = run(label);
    expect(statSync(join(first.path!, '.git')).isDirectory()).toBe(true);

    const linked = runScratchTree({ worktree, label });
    expect(linked.available).toBe(true);
    expect(linked.reused).toBe(false);
    expect(linked.standalone).toBe(false);
    expect(statSync(join(linked.path!, '.git')).isFile()).toBe(true);
    expect(
      git(repo, 'worktree', 'list', '--porcelain').replaceAll('\\', '/'),
    ).toContain(linked.path!.replaceAll('\\', '/'));
  });

  // 【補足】スクラッチパスがシンボリックリンクにすり替えられていても、リンク先（victim）を辿って中身を
  // 消したり `.git` を作ったりせず、リンク自体を置き換えて再構築すること。
  it('rebuilds over a symlink at the path without following it', () => {
    const first = run();
    const victim = join(repo, 'victim');
    mkdirSync(join(victim, 'keep'), { recursive: true });
    rmSync(first.path!, { recursive: true, force: true });
    symlinkSync(victim, first.path!, 'dir');

    const second = run();
    expect(second.available).toBe(true);
    expect(lstatSync(second.path!).isSymbolicLink()).toBe(false);
    expect(existsSync(join(victim, 'keep'))).toBe(true);
    expect(existsSync(join(victim, '.git'))).toBe(false);
  });

  // 【補足】親ディレクトリを書き込み不可にしてツリー作成を失敗させ、失敗が明示され（共有ツリーに
  // フォールバックするなと案内し）、共有ツリーは引き続き「未計測」と報告されることを確認する。
  it.skipIf(!arePermissionBitsEnforced())(
    'reports a tree that could not be built — the shared tree still unmeasured',
    () => {
      const parent = join(repo, '.qwen', 'tmp');
      chmodSync(parent, 0o555);
      try {
        const r = run('prose-exec--round-1--abc123', { fetchedSha: headSha });
        expect(r.available).toBe(false);
        expect(r.standalone).toBe(true);
        expect(r.path).toBeUndefined();
        expect(r.note).toContain(
          'could not stand up a standalone scratch tree',
        );
        expect(r.note).toContain('Do NOT fall back');
        expect(r.sharedTreeUnmeasured).toContain('not measured');
      } finally {
        chmodSync(parent, 0o755);
      }
    },
  );

  it('refuses BEFORE building when the worktree is not at the fetched sha', () => {
    // The identity gate is shared with the linked shape: a standalone tree may
    // only stand at the reviewed head, and a drifted shared worktree is
    // refused before anything is created.
    //
    // 日本語
    // 同一性ゲートはリンク形状と共通: standalone ツリーはレビュー対象 head にしか立てられず、ずれた共有
    // ワークツリーは何かを作る前に拒否される。
    const other = 'f'.repeat(40);
    const r = run('prose-exec--round-1--abc123', { fetchedSha: other });
    expect(r.available).toBe(false);
    expect(r.standalone).toBe(true);
    expect(r.note).toContain('not the fetched PR head');
    expect(
      existsSync(scratchWorktreePath(worktree, 'prose-exec--round-1--abc123')),
    ).toBe(false);
  });

  it('follows the source repository’s object format', () => {
    // An alternates pointer into a store of another format is unusable, so
    // the tree is initialised with the source's format — pinned on a SHA-256
    // repository, where a sha1 `git init` would leave the checkout unable to
    // resolve the reviewed head at all.
    //
    // 日本語
    // 別形式のストアを指す alternates ポインタは使えないので、ツリーは元リポジトリの形式で初期化する——
    // SHA-256 のリポジトリで固定する。sha1 で `git init` すると、チェックアウトがレビュー対象 head を
    // まったく解決できなくなる。
    const repo256 = realpathSync(
      mkdtempSync(join(tmpdir(), 'qwen-scratch-tree-sa256-')),
    );
    try {
      git(repo256, 'init', '-q', '-b', 'main', '--object-format=sha256');
      git(repo256, 'config', 'user.email', 't@t.t');
      git(repo256, 'config', 'user.name', 't');
      writeFileSync(join(repo256, 'a.ts'), 'export const x = 256;\n');
      git(repo256, 'add', '-A');
      git(repo256, 'commit', '-qm', 'head');
      const sha256 = git(repo256, 'rev-parse', 'HEAD');
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      const wt256 = join(repo256, '.qwen', 'tmp', 'review-pr-1');
      mkdirSync(join(repo256, '.qwen', 'tmp'), { recursive: true });
      git(repo256, 'worktree', 'add', '--detach', '-q', wt256, sha256);

      const r = runScratchTree({
        worktree: wt256,
        label: 'prose-exec--round-1--abc123',
        standalone: true,
        fetchedSha: sha256,
      });
      expect(r.available).toBe(true);
      expect(git(r.path!, 'rev-parse', 'HEAD')).toBe(sha256);
      expect(git(r.path!, 'rev-parse', '--show-object-format')).toBe('sha256');
      expect(readFileSync(join(r.path!, 'a.ts'), 'utf8')).toBe(
        'export const x = 256;\n',
      );
    } finally {
      rmSync(repo256, { recursive: true, force: true });
    }
  });

  it('keeps a sha1 source sha1 when the environment asks for sha256 — the format is the source’s, not the knob’s', () => {
    // The sibling test pins the sha256 direction; this pins sha1, against
    // BOTH knobs that flip a bare `git init`: `init.defaultObjectFormat` in
    // the (isolated) global config, and `GIT_DEFAULT_HASH`, its environment
    // spelling. A sha256 store beside a sha1 source cannot read the source's
    // objects through the alternates pointer, so the checkout of the
    // reviewed head fails. The command names the source's format explicitly
    // in both directions — the config knob is what a bare init would honor
    // once the environment is sanitized — and drops the variable from its
    // git environment (pinned on `sanitizedGitEnv` directly, since the
    // explicit flag masks its absence here).
    //
    // 日本語
    // 兄弟テストは sha256 方向を固定し、こちらは sha1 方向を固定する。素の `git init` の形式を変える 2 つの
    // つまみ——（隔離済み）グローバル設定の `init.defaultObjectFormat` と、その環境変数版 `GIT_DEFAULT_HASH`——の
    // 両方に対して。sha1 の元リポジトリの隣に sha256 のストアを作ると、alternates 経由で元のオブジェクトを
    // 読めず、レビュー対象 head のチェックアウトが失敗する。コマンドは両方向で元リポジトリの形式を明示的に
    // 指定し（環境を消毒した後で素の init が従うのは設定のつまみの方）、git 環境からこの変数を取り除く
    // （ここでは明示フラグがその欠如を隠してしまうので、その点は `sanitizedGitEnv` で直接固定している）。
    writeFileSync(
      join(gitIsolation.home, '.gitconfig'),
      '[init]\n\tdefaultObjectFormat = sha256\n',
    );
    const saved = process.env['GIT_DEFAULT_HASH'];
    process.env['GIT_DEFAULT_HASH'] = 'sha256';
    try {
      const r = run(undefined, { fetchedSha: headSha });
      expect(r.available).toBe(true);
      expect(git(r.path!, 'rev-parse', '--show-object-format')).toBe('sha1');
      expect(git(r.path!, 'rev-parse', 'HEAD')).toBe(headSha);
    } finally {
      if (saved === undefined) delete process.env['GIT_DEFAULT_HASH'];
      else process.env['GIT_DEFAULT_HASH'] = saved;
    }
  });

  it('links the review worktree’s node_modules in, like the linked shape', () => {
    mkdirSync(join(worktree, 'node_modules', 'vitest'), { recursive: true });
    const r = run();
    expect(r.dependencies).toEqual({
      linked: 1,
      failed: 0,
      alreadyPresent: false,
      selfLinked: 0,
    });
    expect(
      lstatSync(join(r.path!, 'node_modules', 'vitest')).isSymbolicLink(),
    ).toBe(true);
    // The one write path out of the tree, disclosed where the field doc says.
    // ツリーの外に書き込める唯一の経路（node_modules のシンボリックリンク越しの書き込み）が、フィールドの
    // ドキュメントどおりノートで開示されていること。
    expect(r.note).toContain('a write THROUGH one of');
  });

  it('leaves the shared review worktree untouched — and does not measure it', () => {
    writeFileSync(join(worktree, '__probe__.test.ts'), 'it("x", () => {});');
    const r = run('prose-exec--round-1--abc123', { fetchedSha: headSha });
    expect(r.available).toBe(true);
    // Unmeasured, not clean: the linked shape would have named this file.
    // 「クリーン」ではなく「未計測」: リンク形状ならこのファイルを残骸として挙げていたはず。
    expect(r.sharedTreeResidue).toEqual([]);
    expect(r.sharedTreeUnmeasured).toContain('not measured');
    expect(r.note).not.toContain('NOT clean');
    expect(r.note).toContain('did not measure');
    expect(git(worktree, 'status', '--porcelain')).toBe('?? __probe__.test.ts');
  });

  // 【補足】本物の builder で --standalone をパースし、実際に standalone 形状（`.git` がディレクトリ）に
  // なることを確認する。フラグなしならリンク形状（`.git` がファイル）のまま。
  it('parses --standalone into the field runScratchTree reads', () => {
    const parse = (argv: string[]) =>
      (scratchTreeCommand.builder as (y: Argv) => Argv)(
        yargs([]).strict(),
      ).parseSync(argv) as unknown as ScratchTreeArgs;
    const flagged = runScratchTree(
      parse([
        '--worktree',
        worktree,
        '--label',
        'prose-exec--round-1--cli',
        '--standalone',
      ]),
    );
    expect(flagged.standalone).toBe(true);
    expect(statSync(join(flagged.path!, '.git')).isDirectory()).toBe(true);
    // The verifier's invocation — no flag — still gets the linked shape.
    // 検証者の呼び出し（フラグなし）は引き続きリンク形状になること。
    const plain = runScratchTree(
      parse(['--worktree', worktree, '--label', 'verify--round-1--cli']),
    );
    expect(plain.standalone).toBe(false);
    expect(statSync(join(plain.path!, '.git')).isFile()).toBe(true);
  });
});
