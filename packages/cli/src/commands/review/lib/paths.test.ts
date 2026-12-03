/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lib/paths.ts（`qwen review` サブコマンド群のパス定数・パス計算・
// 書き込み前の安全確認）の単体テスト。主な検証対象は次のとおり:
//   - reviewTrustStateDir / reviewRepositoryRootForWorktree: 信頼状態ディレクトリを ~/.qwen 配下に置き、
//     入れ子 worktree・symlink・大文字小文字違いでも同じリポジトリなら同じ名前空間になること
//   - tmpFile / probeWorktreePath / scratchWorktreePath など: 生成パスが一時ディレクトリから
//     逃げ出さないこと（パストラバーサル対策）と、cleanup.ts と生成側で接尾辞がずれないこと
//   - inertPath: PR 由来のパス文字列から改行・制御文字・不可視文字を無害化すること
//   - ensureReviewTmpDir / assertUnredirectedParent: PR ブランチにコミットされた symlink や
//     サブモジュールで書き込み先を外へ逸らす攻撃を拒否すること
// 実ファイルシステムと実 git を使う統合寄りのテストが多く、symlink を使うケースは Windows でスキップする。

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  assertUnredirectedParent,
  assertWritableOutPath,
  baseWorktreePath,
  commandPrefixed,
  ensureReviewTmpDir,
  repoRelativeOf,
  inertPath,
  lastReviewEffortPath,
  tmpFile,
  probeWorktreePath,
  scratchLabel,
  scratchWorktreePath,
  scratchWorktreePrefix,
  worktreePath,
  PARSE_ARGS_REPORT,
  REVIEW_TRUST_STATE_DIR,
  reviewRepositoryRootForWorktree,
  reviewTrustStateDir,
} from './paths.js';
import { isolateHostGitConfig } from './test-utils.js';

// 【補足】信頼状態ディレクトリ（reviewTrustStateDir）の配置と名前空間の一意性を検証する。
// QWEN_HOME を一時ディレクトリへ差し替え（vi.stubEnv）、Storage.getGlobalQwenDir() の向き先を
// テスト専用にしている。afterEach の vi.unstubAllEnvs() で環境変数を元に戻す。
describe('trusted review state paths', () => {
  let home: string;
  let repo: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'review-state-home-')));
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'review-state-repo-')));
    vi.stubEnv('QWEN_HOME', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  // 【補足】状態ディレクトリが ~/.qwen/review-state 配下にあり、リポジトリ内（PR が書き換え得る場所）に
  // 無いことを確認する。リポジトリ内に置くと PR ブランチから信頼情報を改ざんできてしまう。
  it('keeps repository authority under the global protected root', () => {
    const state = reviewTrustStateDir(repo);
    expect(state.startsWith(join(home, REVIEW_TRUST_STATE_DIR) + sep)).toBe(
      true,
    );
    expect(state.startsWith(repo + sep)).toBe(false);
  });

  // 【補足】`<repo>/.qwen/tmp/review-pr-9` のような入れ子 worktree（さらにその中の入れ子も）が、
  // 外側リポジトリと同じ状態ディレクトリ・同じルートに解決されること（ロック範囲の共有）を確認する。
  it('shares one lock scope across nested review worktrees', () => {
    const outer = join(repo, '.qwen', 'tmp', 'review-pr-9');
    const inner = join(outer, '.qwen', 'tmp', 'review-pr-1');
    expect(reviewTrustStateDir(outer)).toBe(reviewTrustStateDir(repo));
    expect(reviewRepositoryRootForWorktree(inner)).toBe(repo);
  });

  // 【補足】別リポジトリは別のハッシュ（別ディレクトリ）になることを確認する。
  it('separates different repositories', () => {
    const other = realpathSync(
      mkdtempSync(join(tmpdir(), 'review-state-other-')),
    );
    try {
      expect(reviewTrustStateDir(other)).not.toBe(reviewTrustStateDir(repo));
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  // 【補足】大文字小文字だけが違う 2 つのディレクトリを作れるファイルシステム（Linux の ext4 など）では、
  // それらを別リポジトリとして扱うことを確認する。作れない（mkdir が失敗する、または realpath が一致する）
  // 大文字小文字を区別しない FS（macOS/Windows の既定）では検証自体をスキップ（return）する。
  it('keeps case-distinct repositories separate when the filesystem does', () => {
    const parent = realpathSync(
      mkdtempSync(join(tmpdir(), 'review-state-case-')),
    );
    const upper = join(parent, 'Repository');
    const lower = join(parent, 'repository');
    try {
      mkdirSync(upper);
      try {
        mkdirSync(lower);
      } catch {
        return;
      }
      if (realpathSync(upper) === realpathSync(lower)) return;
      expect(reviewTrustStateDir(upper)).not.toBe(reviewTrustStateDir(lower));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  // 【補足】上のテストの裏返し。大文字に変えた綴りが同じ実体（dev と ino が一致）を指す FS でのみ、
  // 同じ状態ディレクトリになることを確認する。綴りが存在しない FS では stat が失敗し何も検証しない。
  it('shares one namespace for case variants of the same repository', () => {
    const variant = join(dirname(repo), basename(repo).toUpperCase());
    let sameRepository = false;
    try {
      const actual = statSync(repo);
      const alternate = statSync(variant);
      sameRepository =
        actual.dev === alternate.dev && actual.ino === alternate.ino;
    } catch {
      return;
    }
    if (sameRepository) {
      expect(reviewTrustStateDir(variant)).toBe(reviewTrustStateDir(repo));
    }
  });

  // 【補足】symlink 経由の別名でも realpath で正規化され、同じ状態ディレクトリになることを確認する。
  // `it.skipIf(条件)` は条件が真ならテストをスキップする vitest の API（Windows では symlink 作成に権限が要るため）。
  it.skipIf(process.platform === 'win32')(
    'uses one namespace for symlink and canonical repository spellings',
    () => {
      const links = realpathSync(
        mkdtempSync(join(tmpdir(), 'review-state-links-')),
      );
      const alias = join(links, 'repository');
      try {
        symlinkSync(repo, alias, 'dir');
        expect(reviewTrustStateDir(alias)).toBe(reviewTrustStateDir(repo));
      } finally {
        rmSync(links, { recursive: true, force: true });
      }
    },
  );

  // 【補足】字句上 `.qwen/tmp` を含まない symlink 経由で入れ子 worktree に到達した場合でも、
  // realpath 後に境界ルールを再適用して外側リポジトリと同じ名前空間になることを確認する
  // （paths.ts の canonicalReviewRepositoryRoot() の 2 回目の切り詰めが必要な理由）。
  it.skipIf(process.platform === 'win32')(
    'recognizes a nested review worktree reached through a symlink',
    () => {
      const nested = join(repo, '.qwen', 'tmp', 'review-pr-9');
      const links = realpathSync(
        mkdtempSync(join(tmpdir(), 'review-state-nested-links-')),
      );
      const alias = join(links, 'repository');
      try {
        mkdirSync(nested, { recursive: true });
        symlinkSync(nested, alias, 'dir');
        expect(reviewTrustStateDir(alias)).toBe(reviewTrustStateDir(repo));
      } finally {
        rmSync(links, { recursive: true, force: true });
      }
    },
  );

  // 【補足】`<root>/.qwen/tmp/<name>` の形でない worktree はルートを決められないので例外になることを確認する。
  it('refuses a worktree outside the review geometry', () => {
    expect(() =>
      reviewRepositoryRootForWorktree(join(repo, 'arbitrary-worktree')),
    ).toThrow(/not shaped like <root>\/\.qwen\/tmp\/<name>/);
  });
});

// 【補足】最後に指定された effort（レビューの労力レベル）の保存先パスを検証する。
describe('lastReviewEffortPath', () => {
  // 【補足】親セッションが渡したプロジェクトディレクトリ（第 2 引数）があれば、その直下を使うことを確認する。
  it('uses the project storage owner exported by the parent session', () => {
    expect(
      lastReviewEffortPath('/workspace/repo', '/runtime/projects/repo'),
    ).toBe(resolve('/runtime/projects/repo/review-last-effort'));
  });

  // 【補足】第 2 引数が無いときは Storage のプロジェクト別ディレクトリへフォールバックし、
  // プロジェクトごとに別パスで、かつリポジトリ内の `.qwen` には置かれない（PR から書き換えられない）ことを確認する。
  it('keeps fallback storage private and project-scoped', () => {
    const first = lastReviewEffortPath('/workspace/one');
    const second = lastReviewEffortPath('/workspace/two');
    expect(first).not.toBe(second);
    expect(first).not.toContain('/workspace/one/.qwen');
    expect(second).not.toContain('/workspace/two/.qwen');
  });
});

describe('PARSE_ARGS_REPORT', () => {
  it('is the literal path the skill writes in Step 0', () => {
    // The skill's Step 0 hard-codes `.qwen/tmp/qwen-review-parse-args.json` as
    // `parse-args --out`. If this constant drifts from that literal the
    // fallback silently stops reading the report and the original bug returns.
    //
    // 日本語
    // SKILL の Step 0 は `parse-args --out` に `.qwen/tmp/qwen-review-parse-args.json` を
    // ハードコードしている。この定数がそのリテラルからずれると、フォールバックが黙ってレポートを
    // 読まなくなり、元のバグが再発する。
    expect(PARSE_ARGS_REPORT).toBe(
      join('.qwen', 'tmp', 'qwen-review-parse-args.json'),
    );
  });
});

// 【補足】tmpFile(target, suffix) が `.qwen/tmp/qwen-review-<target>-<suffix>` を作る際、
// target が 1 つの安全なパス要素に平坦化される（safeTarget 経由）ことを検証する。
describe('tmpFile — target is a single safe component', () => {
  // 【補足】普通のラベル（`pr-6771`、`local`）はそのまま名前に入ることを確認する。
  it('keeps ordinary labels intact', () => {
    expect(tmpFile('pr-6771', 'diff.txt')).toContain(
      'qwen-review-pr-6771-diff.txt',
    );
    expect(tmpFile('local', 'plan.json')).toContain(
      'qwen-review-local-plan.json',
    );
  });

  it('flattens a file-path target so its parent is not a missing directory', () => {
    // `src/foo.ts` used to make `.qwen/tmp/qwen-review-src/foo.ts-diff.txt`, whose
    // `src/` parent nobody created — ENOENT.
    // 日本語
    // 以前は `src/foo.ts` から `.qwen/tmp/qwen-review-src/foo.ts-diff.txt` が作られ、その親の `src/` は
    // 誰も作成していなかったため ENOENT（ファイル/ディレクトリが存在しない）になっていた。
    const p = tmpFile('src/foo.ts', 'diff.txt');
    expect(p).not.toContain('src/foo.ts');
    expect(dirname(p)).toBe(join('.qwen', 'tmp'));
    // The separator is flattened to an underscore, so the target survives as a
    // single component directly under the temp dir.
    // 日本語
    // 区切り文字はアンダースコアに平坦化されるので、target は一時ディレクトリ直下の 1 要素として残る。
    expect(basename(p)).toBe('qwen-review-src_foo.ts-diff.txt');
  });

  // 【補足】`../../evil` のような細工された target でも一時ディレクトリの外へ出られない
  // （パストラバーサル対策）ことを確認する。
  it('refuses to escape the temp dir with a crafted target', () => {
    const p = tmpFile('../../evil', 'diff.txt');
    expect(dirname(p)).toBe(join('.qwen', 'tmp'));
    expect(p).not.toContain('..');
    // The dot-segment traversal is stripped to a plain component, not nested.
    // （ドット区切りによるトラバーサルは取り除かれ、入れ子ではなく普通の 1 要素になる。）
    expect(basename(p)).toBe('qwen-review-evil-diff.txt');
  });
});

// 【補足】テスト有効性プローブ（test-efficacy probe）用の使い捨て worktree パス（`<worktree>-probe`）を検証する。
describe('probeWorktreePath', () => {
  it('appends -probe to an absolute worktree path', () => {
    const worktree = resolve('/a/b/review-pr-1');
    expect(probeWorktreePath(worktree)).toBe(`${worktree}-probe`);
  });

  it('resolves a relative worktree to absolute so it never depends on cwd', () => {
    // The probe drives `git worktree add` with the shared worktree as cwd, so a
    // relative probe path would resolve against that worktree and nest the probe
    // tree inside it. Absolute keeps it a sibling wherever it is called from.
    // 日本語
    // プローブは共有 worktree を cwd として `git worktree add` を実行するので、相対パスだとその
    // worktree を基準に解決され、プローブ用ツリーがその中に入れ子になってしまう。絶対パスにすれば、
    // どこから呼ばれても兄弟（sibling）ディレクトリのままになる。
    expect(probeWorktreePath('.qwen/tmp/review-pr-1')).toBe(
      `${resolve('.qwen/tmp/review-pr-1')}-probe`,
    );
  });

  it('is the single source of the -probe suffix both call sites share', () => {
    // cleanup.ts sweeps `probeWorktreePath(worktreePath(n))`; the probe creates
    // `probeWorktreePath(worktree)`. One helper, one suffix — they cannot drift.
    // 日本語
    // cleanup.ts は `probeWorktreePath(worktreePath(n))` を掃除し、プローブは
    // `probeWorktreePath(worktree)` を作る。ヘルパーも接尾辞も 1 つなので、両者がずれることはない。
    expect(probeWorktreePath(worktreePath(7))).toBe(
      `${resolve(worktreePath(7))}-probe`,
    );
  });
});

// 【補足】エージェントごとの作業用（scratch）worktree パス `<worktree>-scratch-<label>` を検証する。
// label は CLI フラグ経由で外部から来るので、平坦化・長さ制限・空ラベル拒否が安全上重要。
describe('scratchWorktreePath', () => {
  const worktree = resolve('/a/b/review-pr-1');

  it('names the tree after the agent that owns it', () => {
    // The label is what keeps concurrent verifier shards apart; a scratch tree
    // they share is the race the whole mechanism exists to remove.
    // 日本語
    // ラベルこそが並行して動く検証用シャード（verifier shard）同士を分けるものであり、
    // 共有されたスクラッチツリーは、この仕組み全体が取り除くために存在する競合状態（race）そのものである。
    expect(scratchWorktreePath(worktree, 'verify--round-2--abc')).toBe(
      `${worktree}-scratch-verify--round-2--abc`,
    );
    expect(scratchWorktreePath(worktree, 'verify--round-2--abc')).not.toBe(
      scratchWorktreePath(worktree, 'verify--round-2--def'),
    );
  });

  it('resolves a relative worktree so the tree is a SIBLING, not a child', () => {
    // `git worktree add` runs with the review worktree as cwd. A relative path
    // would land the scratch tree inside the one tree it must never touch.
    // 日本語
    // `git worktree add` はレビュー worktree を cwd として実行される。相対パスだと、スクラッチツリーが
    // 決して触れてはいけないそのツリーの中に作られてしまう。
    expect(scratchWorktreePath('.qwen/tmp/review-pr-1', 'verify')).toBe(
      `${resolve('.qwen/tmp/review-pr-1')}-scratch-verify`,
    );
  });

  it('flattens a crafted label instead of following it out of the temp dir', () => {
    // The label reaches this over a CLI flag, and the path it builds is both
    // created by `git worktree add` and later DELETED by cleanup's sweep.
    // 日本語
    // ラベルは CLI フラグ経由でここに届き、それから作られるパスは `git worktree add` で作成され、
    // 後で cleanup の掃除によって「削除」もされる（外へ逃げると任意ディレクトリの削除につながる）。
    const p = scratchWorktreePath(worktree, '../../../etc/passwd');
    expect(p).not.toContain('..');
    expect(dirname(p)).toBe(dirname(worktree));
    expect(p.startsWith(`${worktree}-scratch-`)).toBe(true);
  });

  // 【補足】長いラベルは 64 文字に切り詰められることを確認する（既に深いパスに付く接尾辞なので、
  // パス長の上限を超えないようにする）。
  it('caps a long label — the suffix rides on an already-deep path', () => {
    const p = scratchWorktreePath(worktree, 'v'.repeat(400));
    expect(basename(p).length).toBeLessThanOrEqual(
      'review-pr-1-scratch-'.length + 64,
    );
  });

  it('refuses a label that keeps no path-safe character', () => {
    // `???` and `!!!` are two different labels that flatten to nothing. A
    // fallback would name both trees after the prefix itself — one tree for
    // every shard whose label was unusable, and a path cleanup's prefix sweep
    // matches as a whole family.
    // 日本語
    // `???` と `!!!` は別々のラベルだが、どちらも平坦化すると空になる。フォールバックを設けると、
    // 両方のツリーが接頭辞そのものの名前になってしまう——ラベルが使えなかったすべてのシャードで 1 つのツリーを
    // 共有し、しかも cleanup の接頭辞による掃除がファミリー全体として一致するパスになる。
    expect(() => scratchWorktreePath(worktree, '???')).toThrow(TypeError);
    expect(scratchLabel('???')).toBe('');
  });
});

describe('scratchWorktreePrefix', () => {
  it('is the exact infix cleanup sweeps on, not merely a prefix of the path', () => {
    // Asserting only `path.startsWith(prefix)` is a tautology — the path is
    // BUILT from the prefix — and it holds just as well for a broader prefix,
    // which is the dangerous direction: `cleanup` feeds this to a
    // `startsWith` filter over the temp dir and deletes every match, so a
    // prefix of `…/review-pr-7` alone would delete PR 70's live worktrees.
    // 日本語
    // `path.startsWith(prefix)` だけを確認するのはトートロジー（パスはその接頭辞から「作られて」いる）で、
    // しかもより広い接頭辞でも成り立ってしまう。それは危険な方向だ: `cleanup` はこれを一時ディレクトリに
    // 対する `startsWith` フィルターに渡し、一致したものをすべて削除するので、`…/review-pr-7` だけの
    // 接頭辞では PR 70 の稼働中 worktree まで削除してしまう。
    expect(scratchWorktreePrefix(worktreePath(7))).toBe(
      `${resolve(worktreePath(7))}-scratch-`,
    );
    expect(
      scratchWorktreePath(worktreePath(70), 'x').startsWith(
        scratchWorktreePrefix(worktreePath(7)),
      ),
    ).toBe(false);
  });
});

describe('inertPath', () => {
  // The only sanitizer between a git-reported (PR- or agent-controlled) path
  // and three sinks that render it: a brief the agent treats as its whole
  // instructions, the roster's separator lines, and the orchestrator's
  // terminal. The character class IS the safety property.
  //
  // 日本語
  // git が報告した（PR やエージェントが制御し得る）パスと、それを表示する 3 つの出力先との間にある唯一の
  // サニタイザー: エージェントが自分への指示のすべてとして扱うブリーフ、ロスター（roster）の区切り行、
  // そしてオーケストレーターの端末。置換対象の文字クラスそのものが安全性の担保である。
  it('flattens everything that could act rather than name', () => {
    expect(inertPath('a\nb.ts')).toBe('a b.ts');
    expect(inertPath('a\u001b[31mb.ts')).toBe('a [31mb.ts');
    expect(inertPath('a`b.ts')).toBe('a b.ts');
    // The roster separator glyph — a filename must not be able to forge a
    // block boundary in the text an orchestrator pastes to an agent.
    // 日本語
    // ロスターの区切り記号（罫線文字 U+2500）——オーケストレーターがエージェントに貼り付けるテキストで、
    // ファイル名がブロック境界を偽装できてはならない。
    expect(inertPath('a\u2500b.ts')).toBe('a b.ts');
    // Invisible formatting: a bidi override reverses the rendering of
    // everything after it, and a zero-width joiner hides characters inside a
    // path a reader is being asked to judge.
    // 日本語
    // 不可視の書式文字: 双方向（bidi）オーバーライドはそれ以降の表示を反転させ、ゼロ幅結合子は
    // 読み手が判断を求められているパスの中に文字を隠してしまう。
    expect(inertPath('a\u202eb.ts')).toBe('a b.ts');
    expect(inertPath('a\u200bb.ts')).toBe('a b.ts');
    expect(inertPath('a\ufeffb.ts')).toBe('a b.ts');
    // Line and paragraph separators open a new Markdown line like a newline.
    // （行区切り・段落区切り文字は改行と同じく Markdown の新しい行を始めてしまう。）
    expect(inertPath('a\u2028b.ts')).toBe('a b.ts');
  });

  it('leaves an ordinary path exactly as it is', () => {
    // A sanitizer that mangles the common case makes every rendered path
    // unusable as the command argument the reader is told to run.
    // 日本語
    // よくあるケースまで壊すサニタイザーだと、表示されたパスがすべて、読み手が実行するよう指示される
    // コマンド引数として使えなくなる（アクセント付き文字や空白は残す）。
    expect(inertPath('packages/cli/src/a-b_c.test.ts')).toBe(
      'packages/cli/src/a-b_c.test.ts',
    );
    expect(inertPath('caf\u00e9.ts')).toBe('caf\u00e9.ts');
    expect(inertPath('my probe.ts')).toBe('my probe.ts');
  });
});
describe('repoRelativeOf — the repository root is inside the repository', () => {
  it('does not classify the root itself as an escape', () => {
    // `classifyRunTarget` accepts a directory target, so the root is a
    // reachable one — and calling it an escape split the two sides that must
    // agree: the parent pinned the typed spelling while the child derived
    // `safeTarget('') === 'target'`, so the poll never matched and a review
    // that HAD run reported no verdict. `--file <root>` also threw
    // "resolves to <root>, which is outside the repository at <root>".
    //
    // 日本語
    // `classifyRunTarget` はディレクトリをターゲットとして受け付けるので、ルート自体も到達可能な
    // ターゲットである——それを「脱出（escape）」と判定すると、一致しなければならない両側が食い違った:
    // 親は入力どおりの綴りを固定し、子は `safeTarget('') === 'target'` を導出したため、ポーリングが
    // 一度も一致せず、実際には実行された（HAD run）レビューが判定なしと報告された。さらに `--file <root>` が
    // "resolves to <root>, which is outside the repository at <root>" という例外を投げていた。
    // 【補足】repoRelativeOf(root, 入力パス, cwd) は { rel: ルートからの相対パス, escapes: ルート外か } を返す。
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-rel-')));
    try {
      const out = repoRelativeOf(root, root, root);
      expect(out.escapes).toBe(false);
      expect(out.rel).toBe('');
      // …and a genuine escape still is one.
      // （……そして本当の脱出（`..`）は引き続き脱出と判定される。）
      expect(repoRelativeOf(root, '..', root).escapes).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('assertUnredirectedParent', () => {
  it('refuses a write whose parent chain traverses a symlink', () => {
    // `noFollow` protects the FINAL element only, and the threat is satisfied
    // one layer up: plant `.qwen/tmp` (or `.qwen/review-cache`) as a link —
    // gitignore does not stop `git add -f` — and `mkdirSync(…,
    // {recursive:true})` succeeds through it while the atomic tmp+rename
    // lands the file wherever the link points. Worse for a candidate: the
    // plan then advertises that path, and `cache-commit` reads back a
    // candidate the attacker wrote, promoting forged anchors past validation
    // that is only shape-deep.
    //
    // 日本語
    // `noFollow` が守るのは「最後の」要素だけで、脅威は 1 階層上で成立する: `.qwen/tmp`（または
    // `.qwen/review-cache`）をリンクとして仕込む——gitignore は `git add -f` を止めない——と、
    // `mkdirSync(…, {recursive:true})` はそれを通過して成功し、アトミックな「一時ファイル＋rename」は
    // リンク先にファイルを置いてしまう。候補（candidate）ではさらに悪い: プランがそのパスを告知し、
    // `cache-commit` が攻撃者の書いた候補を読み戻すので、形式チェックしかしない検証を偽のアンカーが
    // すり抜けて昇格（promote）してしまう。
    // 【補足】assertUnredirectedParent(path, 説明, コマンド名) は、親ディレクトリの realpath が字句上の
    // パスと一致しない（途中に symlink がある）場合に例外を投げる。
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'redirect-')));
    try {
      const victim = join(root, 'victim');
      mkdirSync(victim);
      const link = join(root, 'linked');
      symlinkSync(victim, link);
      expect(() =>
        assertUnredirectedParent(
          join(link, 'candidate.json'),
          'cache candidate',
          'fetch-pr',
        ),
      ).toThrow(/resolves to .*Refusing/s);
      // The command name rides the message: three writers share this guard,
      // and a refusal that names none of them is one nobody can act on.
      // 日本語
      // コマンド名はメッセージに含まれる: このガードは 3 つの書き手が共有しており、どれの名前も出さない
      // 拒否メッセージでは誰も対処できない。
      expect(() =>
        assertUnredirectedParent(join(link, 'x.json'), 'cache', 'cache-commit'),
      ).toThrow(/^cache-commit:/);

      // A real directory passes.
      // （実ディレクトリなら通る。）
      expect(() =>
        assertUnredirectedParent(
          join(victim, 'candidate.json'),
          'cache candidate',
          'fetch-pr',
        ),
      ).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a parent that cannot be resolved at all', () => {
    // Unresolvable is not "fine": the write would create it, and what it
    // creates through is exactly what this cannot see.
    // 日本語
    // 解決できないことは「問題なし」ではない: 書き込みはそれを作成することになり、作成時に経由するものこそ
    // この検査からは見えないものだからだ（フェイルクローズ: 判断できなければ拒否）。
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'redirect-')));
    try {
      expect(() =>
        assertUnredirectedParent(
          join(root, 'nope', 'candidate.json'),
          'cache candidate',
          'capture-local',
        ),
      ).toThrow(/cannot resolve the cache candidate directory/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * Windows: every arm here is skipped, and only three of them need to be.
 *
 * The symlink arms do (`symlinkSync` needs a privilege a runner may not
 * have); the index-sweep arms plant through `git update-index --cacheinfo`
 * and touch no link, so they would run. They are skipped anyway because
 * this suite was authored and exercised on POSIX only, and shipping an
 * assertion to a platform nobody ran it on is how a green lane starts
 * lying. The consequence is stated rather than hidden: the tracked-entry
 * refusal, the case fold, the gitlink allowlist and the two fail-closed
 * listing branches are UNVERIFIED on Windows — recorded as follow-up on
 * issue #10974 for whoever can drive that lane.
 *
 * 日本語
 * Windows: ここのテストはすべてスキップされるが、スキップが本当に必要なのはそのうち 3 つだけである。
 *
 * symlink を使うテストは必要（`symlinkSync` にはランナーが持たないかもしれない権限が要る）。一方、
 * インデックス走査のテストは `git update-index --cacheinfo` で仕込みを行いリンクには触れないので、
 * 実行は可能だ。それでもスキップしているのは、このスイートが POSIX でのみ作成・実行されてきたからであり、
 * 誰も実行したことのないプラットフォームへアサーションを出荷することこそ、緑の CI レーンが嘘をつき始める
 * 原因だからである。その帰結は隠さずに記す: 追跡エントリの拒否、大文字小文字の畳み込み（case fold）、
 * gitlink の許可リスト、2 つのフェイルクローズな一覧取得の分岐は Windows では「未検証」であり、
 * そのレーンを回せる人向けのフォローアップとして issue #10974 に記録されている。
 *
 * 【補足】以降の describe は paths.ts の ensureReviewTmpDir() を検証する。`.qwen` / `.qwen/tmp` 自体の
 * symlink、インデックスに追跡された symlink・gitlink、ディスク上の symlink を拒否し、レビューが書かない
 * 場所のリンクや通常ファイルは放置する、という境界を一つずつ確認している。
 */
describe('ensureReviewTmpDir', () => {
  it.skipIf(process.platform === 'win32')(
    'creates a real .qwen/tmp and refuses a symlinked one — or a symlinked .qwen',
    () => {
      // Every side file a round writes lands in `.qwen/tmp` under a
      // deterministic name, and the directory is in-repo: a contributor
      // branch can commit it as a link. One refusal here, before the first
      // write, is what closes the class the per-writer guards kept
      // re-finding (plan, diff, stop, candidate, worktree).
      // 日本語
      // ラウンドが書くサイドファイルはすべて決定的な名前で `.qwen/tmp` に置かれ、そのディレクトリは
      // リポジトリ内にある: コントリビューターのブランチがそれをリンクとしてコミットできる。最初の書き込みの
      // 前にここで一度拒否することが、書き手ごとのガードが何度も見つけ直してきた種類の穴
      // （プラン、diff、停止、候補、worktree）をまとめて塞ぐ。
      // 【補足】ensureReviewTmpDir は cwd 相対で動くため process.chdir で一時ディレクトリへ移動し、
      // finally で必ず元の cwd に戻している。
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmpdir-')));
      const cwd = process.cwd();
      process.chdir(root);
      try {
        ensureReviewTmpDir('capture-local');
        expect(lstatSync(join(root, '.qwen', 'tmp')).isDirectory()).toBe(true);

        const victim = join(root, 'victim');
        mkdirSync(victim);
        rmSync(join(root, '.qwen', 'tmp'), { recursive: true });
        symlinkSync(victim, join(root, '.qwen', 'tmp'));
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /^capture-local: .*tmp is a symbolic link/s,
        );
        expect(readdirSync(victim)).toEqual([]);

        // One layer up, and a DANGLING link both: `lstat` sees the link
        // itself, so neither needs a target to be refused by name.
        // 日本語
        // 1 階層上（`.qwen` 自体）と、リンク先が存在しない（DANGLING）リンクの両方: `lstat` はリンクそのものを
        // 見るので、どちらもリンク先が無くても名前で拒否される。
        rmSync(join(root, '.qwen'), { recursive: true, force: true });
        symlinkSync(victim, join(root, '.qwen'));
        expect(() => ensureReviewTmpDir('fetch-pr')).toThrow(
          /^fetch-pr: \.qwen is a symbolic link/,
        );
        rmSync(join(root, '.qwen'), { force: true });
        mkdirSync(join(root, '.qwen'));
        symlinkSync(join(root, 'nowhere'), join(root, '.qwen', 'tmp'));
        expect(() => ensureReviewTmpDir('fetch-pr')).toThrow(
          /tmp is a symbolic link/,
        );
      } finally {
        process.chdir(cwd);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  /**
   * One planted repository, reused by each arm below. Split rather than run
   * as one `it()`: the arms stage entries at the same paths, so a failure in
   * an early one used to abort the rest and hide what else broke.
   *
   * 日本語
   * 下の各テストで使い回す、仕込み用リポジトリ 1 つ。1 つの `it()` にまとめず分割しているのは、
   * 各テストが同じパスにエントリをステージするため、以前は前半の失敗が残りを中断させ、他に何が壊れたかを
   * 隠してしまっていたから。
   *
   * 【補足】手順: 一時ディレクトリを作り cwd を移す → isolateHostGitConfig() でホストの git 設定の影響を
   * 遮断 → `git init` → `.qwen/tmp` を作成 → `git hash-object -w` で blob を 1 つ書き込む。
   * 戻り値の blob は `--cacheinfo` でインデックスに直接エントリを登録する際の中身として使う。
   * dispose() は隔離解除・cwd 復元・削除を行う後片付け関数。
   */
  function plantedRepo(): {
    root: string;
    git: (...args: string[]) => string;
    blob: string;
    dispose: () => void;
  } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmpdir-')));
    const cwd = process.cwd();
    process.chdir(root);
    const isolation = isolateHostGitConfig();
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-q', '--template=', '.');
    mkdirSync(join(root, '.qwen', 'tmp'), { recursive: true });
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: root,
      encoding: 'utf8',
      input: 'victim.txt',
    }).trim();
    return {
      root,
      git,
      blob,
      dispose: () => {
        isolation.dispose();
        process.chdir(cwd);
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  it.skipIf(process.platform === 'win32')(
    'refuses a TRACKED symlink inside .qwen/tmp by its index entry',
    () => {
      // The directory itself is real; the plant is one level down, at the
      // deterministic name of a file the round writes with `writeFileSync`.
      // Staged straight into the index with nothing on disk, so the refusal
      // can only be the index sweep's — the disk sweep below has no link to
      // see.
      // 日本語
      // ディレクトリ自体は実物で、仕込みは 1 階層下、ラウンドが `writeFileSync` で書くファイルの決定的な
      // 名前にある。ディスクには何も置かずインデックスへ直接ステージするので、拒否するのはインデックス走査
      // しかありえない——後述のディスク走査には見るべきリンクが無い。
      // 【補足】`--cacheinfo 120000,<blob>,<path>` の 120000 は git のファイルモードで symlink を意味する。
      const { git, blob, dispose } = plantedRepo();
      try {
        git(
          'update-index',
          '--add',
          '--cacheinfo',
          `120000,${blob},.qwen/tmp/qwen-review-local-diff.txt`,
        );
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /^capture-local: the workspace tracks a symbolic link at .*qwen-review-local-diff\.txt.*git rm -f/s,
        );
      } finally {
        dispose();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'still refuses after the remedy is only half-followed — the write follows the DISK (R10-3)',
    () => {
      // `git rm --cached` removes only the index entry. The sweep used to
      // read nothing else and pass, while the link stayed on disk for the
      // round's plain `writeFileSync` to follow out of the tree — and
      // `.qwen/*` is gitignored, so `git status` never shows it again.
      // 日本語
      // `git rm --cached` はインデックスのエントリしか消さない。以前の走査はそれ以外何も読まずに通して
      // しまい、その間リンクはディスクに残って、ラウンドの素の `writeFileSync` がそれをたどってツリーの外へ
      // 書き込んでいた——しかも `.qwen/*` は gitignore されているので、`git status` にも二度と表示されない。
      // 【補足】エラーメッセージが案内する対処を半分だけ実行した状態（R10-3: レビュー指摘番号）でも拒否が続くことを確認する。
      const { root, git, dispose } = plantedRepo();
      try {
        const victim = join(root, 'victim.txt');
        writeFileSync(victim, 'ORIGINAL');
        const leaf = join(root, '.qwen', 'tmp', 'qwen-review-local-diff.txt');
        symlinkSync(victim, leaf);
        git('add', '-f', '.qwen/tmp/qwen-review-local-diff.txt');
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /tracks a symbolic link/,
        );
        git('rm', '-q', '--cached', '.qwen/tmp/qwen-review-local-diff.txt');
        expect(lstatSync(leaf).isSymbolicLink()).toBe(true);
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /^capture-local: .*qwen-review-local-diff\.txt is a symbolic link on disk/s,
        );
        // One level down, inside a round-owned directory the round writes
        // INTO, is the same redirect.
        // 日本語
        // 1 階層下、ラウンドが「中に」書き込むラウンド所有のディレクトリ内でも、同じリダイレクトになる。
        rmSync(leaf);
        mkdirSync(join(root, '.qwen', 'tmp', 'qwen-review-local-records'));
        symlinkSync(
          victim,
          join(root, '.qwen', 'tmp', 'qwen-review-local-records', 'r1.json'),
        );
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /qwen-review-local-records.r1\.json is a symbolic link on disk/s,
        );
        rmSync(join(root, '.qwen', 'tmp', 'qwen-review-local-records'), {
          recursive: true,
        });
        // A worktree name is checked at its own entry.
        // （worktree 名はそのエントリ自体で検査される。）
        symlinkSync(root, join(root, '.qwen', 'tmp', 'review-pr-7'));
        expect(() => ensureReviewTmpDir('fetch-pr')).toThrow(
          /review-pr-7 is a symbolic link on disk/,
        );
        rmSync(join(root, '.qwen', 'tmp', 'review-pr-7'));
        // Case-folded: on a case-insensitive filesystem the round's write to
        // `qwen-review-…` resolves through this spelling.
        // 日本語
        // 大文字小文字を畳み込んで判定する: 大文字小文字を区別しない FS では、ラウンドの `qwen-review-…` への
        // 書き込みはこの綴りを通して解決される。
        symlinkSync(
          victim,
          join(root, '.qwen', 'tmp', 'QWEN-Review-local-plan.json'),
        );
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /QWEN-Review-local-plan\.json is a symbolic link on disk/,
        );
        rmSync(join(root, '.qwen', 'tmp', 'QWEN-Review-local-plan.json'));
        // 【補足】一連の拒否の間、リンク先の被害ファイルが一度も書き換えられていないことを最後に確認する。
        expect(readFileSync(victim, 'utf8')).toBe('ORIGINAL');
      } finally {
        dispose();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'leaves links the review never writes through alone',
    () => {
      // The directory is shared — the skill-args file, a model's
      // intermediates — so a link at a name outside the round's namespace
      // is not the round's business, and inside a worktree the links are
      // the checkout's own (`node_modules`).
      // 日本語
      // このディレクトリは共有されている——skill-args ファイルやモデルの中間ファイルなど——ので、ラウンドの
      // 名前空間の外にある名前のリンクはラウンドの関知するところではない。また worktree の中のリンクは
      // そのチェックアウト自身のもの（`node_modules`）である。
      const { root, dispose } = plantedRepo();
      try {
        symlinkSync(root, join(root, '.qwen', 'tmp', 'someone-elses-link'));
        const wt = join(root, '.qwen', 'tmp', 'review-pr-7');
        mkdirSync(join(wt, 'node_modules'), { recursive: true });
        symlinkSync(root, join(wt, 'node_modules', 'pkg'));
        expect(() => ensureReviewTmpDir('capture-local')).not.toThrow();
      } finally {
        dispose();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'leaves a tracked REGULAR file under .qwen/tmp alone — the review overwrites it',
    () => {
      // A fixture that `git add -A`s its whole tree must keep running.
      // （ツリー全体を `git add -A` するフィクスチャも動き続けなければならない。）
      const { root, git, dispose } = plantedRepo();
      try {
        writeFileSync(join(root, '.qwen', 'tmp', 'plain.txt'), 'x');
        git('add', '-f', '.qwen/tmp/plain.txt');
        expect(() => ensureReviewTmpDir('capture-local')).not.toThrow();
      } finally {
        dispose();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'folds case: the spelling a case-insensitive filesystem resolves through',
    () => {
      // `.QWEN/tmp/<name>` is the same file as `.qwen/tmp/<name>` there, and
      // the index can carry either spelling. Matched by folding the index,
      // not by a pathspec, so the refusal is the same on a case-sensitive
      // filesystem. Staged straight into the index (`--cacheinfo`), so the
      // fixture needs no case-folded directory.
      // 日本語
      // 大文字小文字を区別しない FS では `.QWEN/tmp/<name>` は `.qwen/tmp/<name>` と同じファイルであり、
      // インデックスにはどちらの綴りも入り得る。pathspec ではなくインデックス側を畳み込んで照合するので、
      // 大文字小文字を区別する FS でも同じように拒否される。インデックスへ直接ステージ（`--cacheinfo`）
      // するので、フィクスチャに大文字小文字違いのディレクトリは不要。
      const { git, blob, dispose } = plantedRepo();
      try {
        git(
          'update-index',
          '--add',
          '--cacheinfo',
          `120000,${blob},.QWEN/tmp/qwen-review-local-plan.json`,
        );
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /tracks a symbolic link at .*\.QWEN\/tmp\/qwen-review-local-plan\.json/s,
        );
      } finally {
        dispose();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a submodule AT the scratch directory, whose own tree it cannot see',
    () => {
      // `lstat` sees a directory and the index a gitlink; the planted link
      // would live in the submodule's tree, which this index never lists.
      // 日本語
      // `lstat` にはディレクトリに見え、インデックスには gitlink に見える。仕込まれたリンクはサブモジュールの
      // ツリー側にあり、このインデックスには決して列挙されない（見えないので丸ごと拒否する）。
      // 【補足】モード 160000 は gitlink（サブモジュール）。4b825dc… は git の空ツリーのハッシュ。
      const { git, dispose } = plantedRepo();
      try {
        git(
          'update-index',
          '--add',
          '--cacheinfo',
          '160000,4b825dc642cb6eb9a060e54bf8d69288fbee4904,.qwen/tmp',
        );
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /tracks a submodule at .*\.qwen\/tmp/s,
        );
      } finally {
        dispose();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    "does not refuse the review's OWN worktree, tracked as a gitlink below",
    () => {
      // `fetch-pr` creates a worktree at `.qwen/tmp/review-pr-<n>`, and a
      // `git add -A` in a checkout that does not ignore `.qwen/tmp` records
      // it as a gitlink with only a hint — refusing on that blocked every
      // review in the checkout over the round's own scratch directory, and
      // removing the worktree leaves the entry behind. It hides nothing:
      // the round's side files are siblings of that directory, never paths
      // through it. A SYMLINK at that same NAME is still the plant.
      // 日本語
      // `fetch-pr` は `.qwen/tmp/review-pr-<n>` に worktree を作り、`.qwen/tmp` を ignore していない
      // チェックアウトで `git add -A` するとそれがヒント付きの gitlink として記録される——それを拒否すると、
      // ラウンド自身のスクラッチディレクトリのせいでそのチェックアウトのすべてのレビューが止まり、しかも
      // worktree を削除してもエントリは残る。これは何も隠さない: ラウンドのサイドファイルはそのディレクトリの
      // 兄弟であり、決してそれを経由するパスではない。同じ「名前」の SYMLINK は引き続き仕込みとみなす。
      const { git, blob, dispose } = plantedRepo();
      try {
        git(
          'update-index',
          '--add',
          '--cacheinfo',
          `160000,4b825dc642cb6eb9a060e54bf8d69288fbee4904,${join(
            '.qwen',
            'tmp',
            basename(worktreePath(7)),
          )}`,
        );
        expect(() => ensureReviewTmpDir('fetch-pr')).not.toThrow();
        // …and so are the trees derived from it. Named through the HELPERS
        // that own those spellings, not by hand: they exist because the
        // suffixes drifted once when two places spelled them, and the
        // allowlist in `paths.ts` spells them a third time. Rename one there
        // and this stages the new name against the old allowlist, which is
        // the failure a hand-written literal here would hide — in a checkout
        // that would then refuse every review over its own worktree.
        // 日本語
        // ……そこから派生するツリー（probe / base / scratch）も同様。名前は手書きせず、それぞれの綴りを
        // 所有するヘルパー経由で作る: ヘルパーが存在するのは、かつて 2 か所で綴っていたせいで接尾辞が
        // ずれたからであり、`paths.ts` の許可リストは 3 か所目としてそれを綴っている。そこで 1 つ名前を
        // 変えれば、このテストは新しい名前を古い許可リストに対してステージすることになる——手書きの
        // リテラルではそれが隠れてしまい、そのチェックアウトは自分の worktree のせいですべてのレビューを
        // 拒否することになる。
        const wt = worktreePath(7);
        const pr = join('.qwen', 'tmp', basename(wt));
        for (const tree of [
          probeWorktreePath(wt),
          baseWorktreePath(wt),
          scratchWorktreePath(wt, 'build'),
        ]) {
          git(
            'update-index',
            '--add',
            '--cacheinfo',
            `160000,4b825dc642cb6eb9a060e54bf8d69288fbee4904,${join(
              '.qwen',
              'tmp',
              basename(tree),
            )}`,
          );
        }
        expect(() => ensureReviewTmpDir('fetch-pr')).not.toThrow();

        // A gitlink at ANY OTHER name below is still the plant: the round
        // writes THROUGH some of them — the per-target prompt-record
        // directory above all — and a submodule's own tree is not in this
        // index, so a link inside it is invisible here.
        // 日本語
        // それ以外の名前の gitlink は引き続き仕込みとみなす: ラウンドはそのいくつかを「経由して」書き込む
        // ——とりわけターゲットごとのプロンプト記録ディレクトリ——し、サブモジュール自身のツリーはこの
        // インデックスに無いので、その中のリンクはここからは見えない。
        git(
          'update-index',
          '--add',
          '--cacheinfo',
          '160000,4b825dc642cb6eb9a060e54bf8d69288fbee4904,.qwen/tmp/qwen-review-local-plan-prompts',
        );
        expect(() => ensureReviewTmpDir('fetch-pr')).toThrow(
          /tracks a submodule at .*qwen-review-local-plan-prompts/s,
        );
        git(
          'update-index',
          '--force-remove',
          '.qwen/tmp/qwen-review-local-plan-prompts',
        );

        // …and a SYMLINK at exactly that name still is the plant: the
        // exemption is for a GITLINK, which is what `git add -A` records
        // for a worktree — a link there is nothing the review creates.
        // Planted at the name itself, not below it, or the arm would pass
        // on the allowlist's own reject and never exercise that half.
        // (Staged after the gitlink is gone: git will not index two
        // entries at one path.)
        // 日本語
        // ……そしてまさにその名前の SYMLINK も引き続き仕込みである: 例外扱いは GITLINK——`git add -A` が
        // worktree に対して記録するもの——に対してであり、そこにあるリンクはレビューが作るものではない。
        // 名前の「下」ではなく名前そのものに仕込む。そうしないと許可リスト自身の拒否で通ってしまい、
        // こちら半分を検証できない。（gitlink を消してからステージする: git は 1 つのパスに 2 つの
        // エントリを持たせない。）
        git('update-index', '--force-remove', pr);
        git('update-index', '--add', '--cacheinfo', `120000,${blob},${pr}`);
        expect(() => ensureReviewTmpDir('fetch-pr')).toThrow(
          /tracks a symbolic link/,
        );

        // …and so is one DEEPER than a direct child. The round writes at
        // depth 2 — `recordedPromptPath` under the per-target prompt-record
        // directory — so a sweep narrowed to direct children would admit a
        // plant on a path it writes through.
        // 日本語
        // ……直下の子より「深い」ものも同様。ラウンドは深さ 2 で書き込む——ターゲットごとのプロンプト記録
        // ディレクトリ配下の `recordedPromptPath`——ので、直下の子だけに絞った走査では、書き込みが経由する
        // パス上の仕込みを見逃してしまう。
        git('update-index', '--force-remove', pr);
        git(
          'update-index',
          '--add',
          '--cacheinfo',
          `120000,${blob},${join(pr, 'x.txt')}`,
        );
        expect(() => ensureReviewTmpDir('fetch-pr')).toThrow(
          /tracks a symbolic link/,
        );
      } finally {
        dispose();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses an INDEX-ONLY link at the scratch directory, and one level up',
    () => {
      // A checkout with `core.symlinks=false`, or a link a later step
      // replaced on disk by a real directory: `lstat` passes, the index
      // still says plant.
      // 日本語
      // `core.symlinks=false` のチェックアウトや、後の手順でディスク上のリンクが実ディレクトリに置き換えられた
      // 場合: `lstat` は通るが、インデックスは依然として仕込みだと示している。
      const { git, blob, dispose } = plantedRepo();
      try {
        git('update-index', '--add', '--cacheinfo', `120000,${blob},.qwen/tmp`);
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /tracks a symbolic link at .*\.qwen\/tmp\b/s,
        );
        git('update-index', '--force-remove', '.qwen/tmp');
        git('update-index', '--add', '--cacheinfo', `120000,${blob},.qwen`);
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /tracks a symbolic link at .*\.qwen\b/s,
        );
      } finally {
        dispose();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'reads an index past the default 1 MiB buffer rather than failing closed on it',
    () => {
      // 【補足】execFileSync の既定 maxBuffer（1 MiB）を超える `git ls-files -s` 出力でも、
      // バッファあふれを理由に誤って拒否（フェイルクローズ）せず、正しく読み切れることを確認する。
      // `--index-info` で 2 万件の通常ファイルエントリを一括登録し、出力が 1 MiB を超えることも確かめている。
      const { root, blob, dispose } = plantedRepo();
      try {
        const bulk = Array.from(
          { length: 20000 },
          (_, i) =>
            `100644 ${blob} 0\t.qwen/tmp/plain/${'p'.repeat(60)}-${i}.txt`,
        ).join('\n');
        execFileSync('git', ['update-index', '--add', '--index-info'], {
          cwd: root,
          input: `${bulk}\n`,
        });
        expect(
          execFileSync('git', ['ls-files', '-s'], {
            cwd: root,
            maxBuffer: 64 * 1024 * 1024,
          }).length,
        ).toBeGreaterThan(1024 * 1024);
        expect(() => ensureReviewTmpDir('capture-local')).not.toThrow();
      } finally {
        dispose();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses when git cannot answer INSIDE a repository — from the cwd or an ancestor',
    () => {
      // git unusable inside a repository — absent from PATH here, dubious
      // ownership or a ceiling directory in the field — is a refusal, not
      // "outside any repository": the `.git` above decides that, and a git
      // that cannot list the index cannot vouch for it either.
      // 日本語
      // リポジトリ内で git が使えない——ここでは PATH に無い、実運用では所有者が疑わしい（dubious
      // ownership）やシーリングディレクトリ（ceiling directory）——場合は拒否であり、「リポジトリの外」とは
      // みなさない: それを決めるのは上位の `.git` であり、インデックスを列挙できない git はそれを保証できない。
      // 【補足】PATH を存在しないディレクトリに差し替えて git を見つからなくし、finally で元に戻している。
      const { root, dispose } = plantedRepo();
      const savedPath = process.env['PATH'];
      process.env['PATH'] = join(root, 'no-git-here');
      try {
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /^capture-local: could not list the tracked entries under/,
        );
        // …from a SUBDIRECTORY too, where the `.git` that decides it is an
        // ancestor and not the cwd — a review runs from wherever the
        // operator started it, and a one-level check would fail open there.
        // 日本語
        // ……サブディレクトリからでも同様。そこでは判断を決める `.git` は cwd ではなく祖先にある——レビューは
        // オペレーターが起動した場所から実行されるので、1 階層だけの検査ではそこでフェイルオープン（素通し）
        // になってしまう。
        mkdirSync(join(root, 'packages', 'cli'), { recursive: true });
        process.chdir(join(root, 'packages', 'cli'));
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /^capture-local: could not list the tracked entries under/,
        );
        // …and a directory under no repository at all still passes: the
        // walk answers "outside", and a review outside a repo has no index
        // to consult.
        // 日本語
        // ……そしてどのリポジトリにも属さないディレクトリは引き続き通る: 祖先をたどる処理が「外」と答え、
        // リポジトリ外のレビューには参照すべきインデックスが無い。
        const bare = realpathSync(mkdtempSync(join(tmpdir(), 'norepo-')));
        process.chdir(bare);
        try {
          expect(() => ensureReviewTmpDir('capture-local')).not.toThrow();
        } finally {
          process.chdir(root);
          rmSync(bare, { recursive: true, force: true });
        }
      } finally {
        process.env['PATH'] = savedPath;
        dispose();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses an index git cannot parse at all',
    () => {
      // 【補足】`.git/index` を壊して git ls-files を失敗させ、その場合も「追跡なし」とみなさず拒否する
      // （フェイルクローズ）ことを確認する。
      const { root, dispose } = plantedRepo();
      try {
        writeFileSync(join(root, '.git', 'index'), 'not an index');
        expect(() => ensureReviewTmpDir('capture-local')).toThrow(
          /^capture-local: could not list the tracked entries under/,
        );
      } finally {
        dispose();
      }
    },
  );
});

describe('ensureReviewTmpDir — the guarded set is pinned, not documented', () => {
  it('names every module that builds a scratch path from the shared helpers', () => {
    // `ensureReviewTmpDir`'s docblock says the unguarded commands "run
    // after one of them in the same checkout" — a prose invariant about
    // SKILL ordering, not a property of the code, and a new module or a
    // new SKILL step escapes it with every suite green. This inventory is
    // the drift detector: a module that builds a scratch path from
    // `REVIEW_TMP_DIR` or `tmpFile()` either guards it or is listed here
    // with the reason it need not.
    //
    // Scoped honestly, and narrower than the docblock's invariant: a module
    // that hand-spells the literal, or takes the directory from a caller's
    // `--out` (as `plan-diff` does), is invisible here. What it does close
    // is the shape a new writer in this codebase actually takes — the
    // helpers are how every existing one names the directory.
    //
    // 日本語
    // `ensureReviewTmpDir` の docblock は、ガードしないコマンドは「同じチェックアウトでそれらのいずれかの後に
    // 実行される」と述べている——これは SKILL の実行順についての文章上の不変条件であり、コードの性質ではない。
    // 新しいモジュールや新しい SKILL の手順は、全スイートが緑のままこれをすり抜けられる。この一覧（inventory）が
    // そのずれの検出器である: `REVIEW_TMP_DIR` や `tmpFile()` からスクラッチパスを組み立てるモジュールは、
    // ガードを呼ぶか、ここに不要な理由付きで載るかのどちらかでなければならない。
    //
    // 範囲は正直に限定しており、docblock の不変条件より狭い: リテラルを手書きするモジュールや、呼び出し元の
    // `--out` からディレクトリを受け取るモジュール（`plan-diff` のように）はここでは見えない。ただし塞いでいるのは、
    // このコードベースで新しい書き手が実際にとる形である——既存の書き手はすべてヘルパーでディレクトリを命名している。
    //
    // 【補足】仕組み: packages/cli/src 配下の非テスト .ts をすべて読み、REVIEW_TMP_DIR か tmpFile( を含むのに
    // ensureReviewTmpDir( を呼ばず、下の許可リストにも無いファイルがあれば失敗する。Map のキーは src からの
    // 相対パス、値は「ガード不要の理由」（テストの判定には使わず、人間向けの記録）。
    const unguardedByDesign = new Map([
      [
        'commands/review/cleanup.ts',
        'deletes and reads only, and keeps its own ancestor gate',
      ],
      ['commands/review/run.ts', 'reads the artifacts a capture already wrote'],
      [
        'commands/review/lib/sandboxed-exec.ts',
        'names the directory to mount it, writes none',
      ],
      ['commands/review/lib/paths.ts', 'is the guard'],
      [
        'commands/review/compose-review.ts',
        'reads a stop sidecar and removes one; its --out write needs the ' +
          'composed input a capture wrote, so it is never a round first writer',
      ],
      [
        'services/review-worktree-lease.ts',
        'writes under a repository root its CALLER supplies, which the ' +
          'cwd-scoped guard cannot check; its only writing caller is ' +
          'fetch-pr, which guards the cwd it then passes',
      ],
      [
        'commands/review/lib/local-diff.ts',
        'names the directory to filter review plumbing out of a captured ' +
          'diff, writes none',
      ],
      [
        'commands/review/lib/worktree.ts',
        'names the directory to tell whether a path is inside a review ' +
          'mount; what it writes lands in an OS temp dir or inside a ' +
          'worktree fetch-pr created under the guard',
      ],
      [
        'commands/review/revert-hunk.ts',
        'names the directory to bound its --tree ancestor walk; its patch ' +
          'goes to an OS temp dir, and its --out report needs the --diff a ' +
          'capture wrote and the --tree fetch-pr created, so it is never a ' +
          'round first writer',
      ],
      [
        'commands/review/base-tree.ts',
        'names the directory to bound its resolution-ancestor walk; it ' +
          'writes beside the --worktree fetch-pr created under the guard, ' +
          'so it is never a round first writer',
      ],
    ]);
    // 【補足】import.meta.url は ESM で「このモジュール自身の URL」。fileURLToPath でファイルパスに変換し、
    // lib/ から 3 階層上（packages/cli/src）を走査のルートにしている。walk は再帰的に .ts（テスト以外）を集める。
    const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
    const walk = (rel: string): string[] =>
      readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? walk(`${rel}/${e.name}`)
          : e.name.endsWith('.ts') && !e.name.includes('.test.')
            ? [`${rel}/${e.name}`.replace(/^\.\//, '')]
            : [],
      );
    const files = walk('.');
    // The scan is only as good as its reach: a refactor that moves the
    // review commands elsewhere would otherwise leave it passing over
    // nothing at all.
    // 日本語
    // この走査は届く範囲次第である: レビューのコマンドを別の場所へ移すリファクタリングがあると、
    // さもなければ何も走査しないまま合格してしまう。
    expect(files.length).toBeGreaterThan(50);
    const unguarded: string[] = [];
    for (const file of files) {
      const src = readFileSync(join(root, file), 'utf8');
      if (!/\bREVIEW_TMP_DIR\b|\btmpFile\(/.test(src)) continue;
      // A CALL, not a mention: a module that names the guard only in a
      // comment ("that is the captures' job, not ours") would otherwise
      // exempt itself from the very inventory this is.
      // 日本語
      // 言及ではなく「呼び出し」で判定する: ガードの名前をコメントで触れるだけのモジュール（「それは
      // キャプチャの仕事で、こちらのではない」）が、まさにこの一覧から自分を除外できてしまわないように。
      if (src.includes('ensureReviewTmpDir(')) continue;
      if (unguardedByDesign.has(file)) continue;
      unguarded.push(file);
    }
    expect(unguarded).toEqual([]);
    // …and the allowlist itself does not rot: an entry for a module that
    // has since taken the guard, or vanished, is a stale exemption.
    // 日本語
    // ……そして許可リスト自体も腐らせない: その後ガードを呼ぶようになった、あるいは消えたモジュールの
    // エントリは古い例外である（消えたファイルは readFileSync が例外を投げて失敗する）。
    for (const file of unguardedByDesign.keys()) {
      const src = readFileSync(join(root, file), 'utf8');
      expect(src.includes('ensureReviewTmpDir(')).toBe(
        file === 'commands/review/lib/paths.ts',
      );
    }
  });
});

describe('commandPrefixed', () => {
  it('prefixes a message once, however it arrives', () => {
    // The entry guard names its command in the refusal, and three handlers
    // prefix whatever they catch: unguarded, the operator reads
    // `plan-diff: plan-diff: …`.
    // 日本語
    // 入口のガードは拒否メッセージにコマンド名を含め、3 つのハンドラーは捕まえたものに何でも接頭辞を付ける:
    // 対策しないと、オペレーターは `plan-diff: plan-diff: …` を読むことになる。
    expect(commandPrefixed('plan-diff', 'no such file')).toBe(
      'plan-diff: no such file',
    );
    expect(
      commandPrefixed('plan-diff', 'plan-diff: .qwen/tmp is a symbolic link'),
    ).toBe('plan-diff: .qwen/tmp is a symbolic link');
    // Another command's prefix is part of the message, not this one's.
    // （別コマンドの接頭辞はメッセージの一部であり、このコマンドのものではないので残す。）
    expect(commandPrefixed('plan-diff', 'fetch-diff: upstream said no')).toBe(
      'plan-diff: fetch-diff: upstream said no',
    );
  });
});

describe('ensureReviewTmpDir — the scratch directory as the target itself', () => {
  it.skipIf(process.platform === 'win32')(
    'refuses when .qwen/tmp itself is the link, not only a path under it',
    () => {
      // `--out .qwen/tmp` is the one spelling that is equal to the scratch
      // directory rather than under it; both predicates that gate the guard
      // have to admit it, so the guard has to answer for it.
      // 日本語
      // `--out .qwen/tmp` は、スクラッチディレクトリの「配下」ではなくそれと「等しい」唯一の綴りである。
      // ガードを起動する 2 つの述語（predicate）の両方がこれを受け入れねばならず、したがってガードが
      // これに責任を持たなければならない。
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmpdir-')));
      const cwd = process.cwd();
      process.chdir(root);
      try {
        const victim = join(root, 'victim');
        mkdirSync(victim);
        mkdirSync(join(root, '.qwen'));
        symlinkSync(victim, join(root, '.qwen', 'tmp'));
        expect(() => ensureReviewTmpDir('fetch-diff')).toThrow(
          /^fetch-diff: .*tmp is a symbolic link/s,
        );
      } finally {
        process.chdir(cwd);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe('canonicalise walk-up — backslash is a POSIX filename byte', () => {
  it.skipIf(process.platform === 'win32')(
    'keeps a leading backslash through the ancestor walk',
    () => {
      // R23: the walk-up strip treated `\` as a separator on POSIX, so a
      // dangling symlink literally named `\link` (realpath THROWS on a
      // dangling link, which is what reaches the walk at all) came back as
      // `link` — the capture then diffed a different name and the real
      // entry dropped mutely; this PR's own `notes\` fixtures insist the
      // byte is ordinary. Only the platform's separators are stripped now.
      // 日本語
      // R23（レビュー指摘番号）: 祖先をたどる際の末尾除去が POSIX でも `\` を区切り文字として扱っていたため、
      // 文字どおり `\link` という名前のリンク先が存在しない symlink（存在しないリンクでは realpath が「例外を
      // 投げる」ので、そもそもこの walk に到達する）が `link` として返ってきた——その結果キャプチャは別の名前で
      // diff を取り、本来のエントリは黙って落ちていた。この PR 自身の `notes\` フィクスチャも、その文字は普通の
      // バイトだと主張している。現在はプラットフォームの区切り文字だけを除去する。
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'repo-rel-')));
      try {
        symlinkSync('no-such-target', join(root, '\\link'));
        const out = repoRelativeOf(root, '\\link', root);
        expect(out.escapes).toBe(false);
        expect(out.rel).toBe('\\link');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe('assertWritableOutPath — the up-front --out ruling', () => {
  it('refuses a repeated --out, which yargs hands over as an array, with a message that says so', () => {
    // Not `out.trim is not a function`: that reads as a crash in the
    // command, and the operator cannot tell it is their argument.
    // 日本語
    // `out.trim is not a function` ではいけない: それはコマンドのクラッシュに見え、オペレーターには自分の
    // 引数の問題だと分からない。
    // 【補足】yargs は同じオプションが複数回指定されると配列で渡す。TypeError（使い方の誤り）として扱う。
    expect(() => assertWritableOutPath(['a.json', 'b.json'])).toThrow(
      TypeError,
    );
    expect(() => assertWritableOutPath(['a.json', 'b.json'])).toThrow(
      '--out must be given once, as a file path',
    );
    // `--no-out` arrives as `false`; nothing was given twice, so the message
    // is the blank value's.
    // 日本語
    // `--no-out` は `false` として届く。何も 2 回指定されていないので、メッセージは空値のものになる。
    for (const shape of [false, true, undefined]) {
      expect(() => assertWritableOutPath(shape)).toThrow(TypeError);
      expect(() => assertWritableOutPath(shape)).toThrow(
        '--out must name a file path',
      );
    }
  });

  // 【補足】空白のみ・末尾区切り文字付き・既存ディレクトリは拒否し、通常のファイルパスは受け入れることを確認する
  // （取得処理の前に使い方の誤りとして弾くため）。
  it('refuses a blank value, a trailing separator and an existing directory, and admits a file path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'out-path-'));
    try {
      expect(() => assertWritableOutPath('  ')).toThrow(
        '--out must name a file path',
      );
      expect(() => assertWritableOutPath(join(dir, 'later') + '/')).toThrow(
        '--out names a directory, not a file',
      );
      expect(() => assertWritableOutPath(dir)).toThrow(
        '--out names a directory, not a file',
      );
      expect(() => assertWritableOutPath(join(dir, 'plan.json'))).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
