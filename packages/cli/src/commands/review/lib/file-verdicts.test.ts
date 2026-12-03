/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real git for the blob listings — content addressing IS git's behaviour, and
// the property under test (a rebase that preserves a file's pair preserves
// its verdict) only means anything against real object ids. The parsing half
// is the usual untrusted-boundary posture: the map lives in a model-promoted
// cache, so malformed → null, never a throw.
// blob の一覧は実際の Git から取る。
// 内容による識別は Git 自身の働きであり、リベース前後でファイルの組が同じなら判定を引き継げるという性質は実際のオブジェクトIDで確かめてこそ意味がある。
// 解析側はモデルが採用したキャッシュを信頼せず、不正なマップには例外を出さず null を返す。

// 【補足】このファイルの役割: file-verdicts.ts（ファイルごとの「レビュー済み判定」を、コミット SHA ではなく
// Git ツリーエントリ `<mode> <oid>` のベース側・head 側の組で記録し、リベース後も引き継げるようにする仕組み）のテスト。
// 主な検証対象:
//   - blobsAt / blobPairs: 実際の一時 Git リポジトリでツリーエントリを列挙する（モード・.gitattributes・
//     作業ディレクトリ非依存・不正な ref・__proto__ という名前・200 件超・コロン付き名・U+FFFD を含む名前）
//   - readFileVerdicts: キャッシュから読み戻したマップを検証し、不正なら null（例外にしない）
//   - changedPairs: 前回の記録と現在の組を比べ、判定を引き継げないファイルを列挙する（迷ったら変更扱い＝fail closed）
// 生成側の本番呼び出し元は packages/cli/src/commands/review/fetch-pr.ts（blobPairs() の結果をキャッシュ候補に書き出す）。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NO_BLOB,
  blobsAt,
  blobPairs,
  changedPairs,
  readFileVerdicts,
} from './file-verdicts.js';
import { UNHASHABLE } from './local-anchor.js';
import { isolateHostGitConfig } from './test-utils.js';

// 【補足】各テストで作り直す一時リポジトリのパス、元の作業ディレクトリ、ホストの Git 設定を隔離するハンドル。
// `ReturnType<typeof isolateHostGitConfig>` は「関数の戻り値の型」を取り出す TypeScript の型演算（Java にはない書き方）。
let repo: string;
let cwd: string;
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function write(rel: string, content: string): void {
  const abs = join(repo, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

// 【補足】毎回まっさらな Git リポジトリを一時ディレクトリに作り、そこへ chdir する。
// isolateHostGitConfig()（test-utils.ts）でホストの ~/.gitconfig（gpgsign やフック等）の影響を遮断し、
// 署名なしでコミットできるよう設定する。realpathSync は macOS の /tmp シンボリックリンク等で
// Git が返すパスと比較がずれないようにするため。
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'review-fv-')));
  cwd = process.cwd();
  process.chdir(repo);
  gitIsolation = isolateHostGitConfig();
  git('init', '-q', '--template=', '.');
  git('config', 'user.email', 'a@b');
  git('config', 'user.name', 'a');
  git('config', 'commit.gpgsign', 'false');
});

afterEach(() => {
  process.chdir(cwd);
  rmSync(repo, { recursive: true, force: true });
  gitIsolation.dispose();
});

// 【補足】ツリーエントリの列挙そのものの正しさを、実際の Git で検証するグループ。
// 末尾の `!` は TypeScript の非 null アサーション（null でないと宣言して型から null を外す。実行時の検査はしない）。
describe('blobsAt / blobPairs', () => {
  // 【補足】存在するパスは "100644 <oid>" 形式、存在しないパスは NO_BLOB（'absent'）になることを確認する。
  it('lists mode+oid identities at a ref, absent paths as NO_BLOB', () => {
    write('a.ts', 'A\n');
    write('dir/b.ts', 'B\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'one');
    const sha = git('rev-parse', 'HEAD');
    const blobs = blobsAt(repo, sha, ['a.ts', 'dir/b.ts', 'missing.ts'])!;
    expect(blobs['a.ts']).toMatch(/^100644 [0-9a-f]{40,64}$/);
    expect(blobs['dir/b.ts']).toMatch(/^100644 [0-9a-f]{40,64}$/);
    expect(blobs['missing.ts']).toBe(NO_BLOB);
    // Content-addressed: the oid half equals what hash-object computes.
    // 内容で識別するため、oid の部分は hash-object で算出した値に一致する。
    expect(blobs['a.ts']).toBe(`100644 ${git('hash-object', '--', 'a.ts')}`);
  });

  it('the identity carries the MODE: an exec-bit flip alone changes the pair', () => {
    write('run.sh', 'echo hi\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    git('update-index', '--chmod=+x', 'run.sh');
    git('commit', '-q', '--no-verify', '-m', 'chmod only');
    const head = git('rev-parse', 'HEAD');
    const recorded = blobPairs(repo, base, base, ['run.sh'])!;
    const current = blobPairs(repo, base, head, ['run.sh'])!;
    // Same bytes both sides — git diff still prints old/new mode lines, and
    // the pair must move with them.
    // 両側のバイトが同じでも git diff は変更前後のモードを表示する。
    // 記録する組もそれに伴って変わる必要がある。
    expect(changedPairs(recorded, current, ['run.sh'])).toEqual(['run.sh']);
  });

  it('an attribute change retires the verdict, blobs byte-identical or not', () => {
    // What a round REVIEWS is the rendering, and `.gitattributes` decides it:
    // `binary` turns hunks into "Binary files … differ" for the same bytes.
    // A `<mode> <oid>` identity cannot see that, so the clean verdict
    // transferred over a diff no round ever read.
    // レビューで読んでいるのは表示された差分で、同じバイト列でも .gitattributes の binary が指定されると、ハンクの代わりにバイナリの差異だけが表示される。
    // モードと oid だけでは区別できず、以前はどのラウンドも読んでいない差分へ問題なしの判定を引き継いでいた。
    write('data.txt', 'line1\n');
    write('.gitattributes', 'data.txt binary\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    // The attribute goes away; `data.txt` itself is untouched.
    // 属性が取り除かれるが、data.txt 自体に変更はない。
    write('.gitattributes', '\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'attributes only');
    const head = git('rev-parse', 'HEAD');

    const recorded = blobPairs(repo, base, base, ['data.txt'])!;
    const current = blobPairs(repo, base, head, ['data.txt'])!;
    // The pair itself did NOT move — which is exactly the hole.
    // 組自体は変わっていない。
    // 以前の判定が見落としていたのはこの場合である。
    expect(recorded['data.txt']).toEqual(current['data.txt']);
    // …and the attributes file was recorded even though the caller never
    // named it, so the consumer can see the move.
    // 呼び出し側が指定していなくても属性ファイルを記録したので、読み手はその変更を認識できる。
    expect(recorded['.gitattributes']).toBeDefined();
    expect(changedPairs(recorded, current, ['data.txt'])).toEqual(['data.txt']);
  });

  it('records the governing .gitattributes of every directory on the path', () => {
    // One `.gitattributes` governs a subtree, so the set that applies to a
    // path is every ancestor's. Recording only the root's would let a nested
    // one change unseen.
    // 一つの .gitattributes はその配下を対象にするので、パスに適用され得るものはすべての祖先ディレクトリにある。
    // ルートの分だけ記録すると、下位ディレクトリの変更が見えない。
    write('pkg/deep/a.ts', 'A\n');
    write('pkg/.gitattributes', '*.ts text\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'nested attributes');
    const sha = git('rev-parse', 'HEAD');
    const pairs = blobPairs(repo, sha, sha, ['pkg/deep/a.ts'])!;
    expect(pairs['pkg/.gitattributes']).toBeDefined();
    expect(pairs['pkg/.gitattributes'].base).not.toBe(NO_BLOB);
    // The ones that do not exist are recorded inert rather than omitted, so
    // their later APPEARANCE is a move the consumer sees.
    // 存在しないものも省かず、現在は影響しない状態として記録する。
    // 後で出現すれば読み手が変更として検出できる。
    expect(pairs['.gitattributes']).toEqual({ base: NO_BLOB, head: NO_BLOB });
    expect(pairs['pkg/deep/.gitattributes']).toEqual({
      base: NO_BLOB,
      head: NO_BLOB,
    });
  });

  // 【補足】process.cwd() がサブディレクトリでも、リポジトリのルート基準で同じ結果になることを確認する。
  it('is cwd-independent: identical listings from the root and a subdirectory', () => {
    write('pkg/deep/a.ts', 'A\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'one');
    const sha = git('rev-parse', 'HEAD');
    const fromRoot = blobsAt(repo, sha, ['pkg/deep/a.ts']);
    const prev = process.cwd();
    process.chdir(join(repo, 'pkg'));
    try {
      // Unpinned, the pathspec would miss from here and read NO_BLOB — the
      // silent everything-absent shape that converts a fallback into a skip.
      // 作業ディレクトリを固定しないと、ここからの pathspec は一致せず NO_BLOB になり、すべて不在として代替処理が暗黙にスキップされてしまう。
      expect(blobsAt(repo, sha, ['pkg/deep/a.ts'])).toEqual(fromRoot);
    } finally {
      process.chdir(prev);
    }
  });

  // 【補足】ref が不正なとき「全部不在」ではなく null（使用不可）を返すこと。全部不在だと差分全体を新規扱いする等の誤判定につながるため。
  it('returns null — unusable, not "everything absent" — on a bad ref, and on ONE bad side of a pair', () => {
    write('a.ts', 'A\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'one');
    const sha = git('rev-parse', 'HEAD');
    expect(blobsAt(repo, 'deadbeef', ['a.ts'])).toBeNull();
    expect(blobPairs(repo, 'deadbeef', sha, ['a.ts'])).toBeNull();
    expect(blobPairs(repo, sha, 'deadbeef', ['a.ts'])).toBeNull();
  });

  // 【補足】この仕組みの核心: commit --amend で SHA が変わっても、内容が同じなら組が一致し判定を引き継げることを確認する。
  it('pairs survive a history rewrite that preserves content', () => {
    write('a.ts', 'A\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    const base1 = git('rev-parse', 'HEAD');
    write('a.ts', 'A2\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'change');
    const head1 = git('rev-parse', 'HEAD');
    // Rewrite history: same tree contents, brand-new shas.
    // 履歴を書き換える。
    // ツリーの内容は同じだが SHA は新しくなる。
    git('commit', '--amend', '-q', '--no-verify', '-m', 'change (amended)');
    const head2 = git('rev-parse', 'HEAD');
    expect(head2).not.toBe(head1);
    expect(blobPairs(repo, base1, head1, ['a.ts'])).toEqual(
      blobPairs(repo, base1, head2, ['a.ts']),
    );
  });

  it('records a file literally named __proto__ at capture, not only on compare', () => {
    // On a plain object the producer's `out['__proto__'] = …` is a silent
    // no-op and the path would read absent at both refs — a pair that never
    // transfers, so the failure is over-review, but the record would be
    // wrong. Null-prototype maps on the producer side are what this pins.
    // 通常のオブジェクトでは __proto__ をキーにする生成側の代入が黙って反映されず、両 ref ともパス不在になる。
    // 不在を含む組の判定は引き継がないため余分な再レビューにとどまるが、記録は正しくない。
    // 生成側がプロトタイプのないマップを使うことを確かめる。
    write('__proto__', 'A\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'proto');
    const sha = git('rev-parse', 'HEAD');
    expect(blobsAt(repo, sha, ['__proto__'])!['__proto__']).toMatch(
      /^100644 [0-9a-f]{40,64}$/,
    );
    expect(blobPairs(repo, sha, sha, ['__proto__'])!['__proto__'].head).toMatch(
      /^100644 [0-9a-f]{40,64}$/,
    );
  });

  // 【補足】blobsAt() は 200 パスごとに git ls-tree を分けて実行するので、その境界を超える 201 件でも全件が対応付くことを確認する。
  it('a batch past 200 paths still maps every file', () => {
    const many: string[] = [];
    for (let i = 0; i < 201; i++) {
      const p = `many/f${String(i).padStart(3, '0')}.txt`;
      write(p, String(i));
      many.push(p);
    }
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'many');
    const sha = git('rev-parse', 'HEAD');
    const blobs = blobsAt(repo, sha, many)!;
    for (const p of many) expect(blobs[p]).toMatch(/^100644 [0-9a-f]{40,64}$/);
  });
});

describe('blobsAt — pathspec magic', () => {
  // ':' is a reserved NTFS character (drive / ADS separator): the write
  // itself throws on Windows, where the merge-queue leg runs this suite.
  // コロンは NTFS の予約文字でドライブや代替データストリームの区切りに使う。
  // マージキューでこのテストを走らせる Windows ではファイルの書き込み自体が例外になる。
  it.skipIf(process.platform === 'win32')(
    'a colon-prefixed filename lists literally under --literal-pathspecs',
    () => {
      write(':weird.ts', 'W\n');
      git('add', '-A');
      git('commit', '-q', '--no-verify', '-m', 'colon');
      const sha = git('rev-parse', 'HEAD');
      const blobs = blobsAt(repo, sha, [':weird.ts'])!;
      expect(blobs[':weird.ts']).toMatch(/^100644 [0-9a-f]{40,64}$/);
    },
  );
});

describe('blobsAt — decode aliasing', () => {
  it.skipIf(process.platform === 'win32')(
    'refuses the whole listing when a path cannot decode faithfully',
    () => {
      // U+FFFD in a decoded path is ambiguous by construction: it is either
      // a filename literally containing the replacement character (this
      // fixture) or a filename whose invalid byte the decode destroyed. The
      // two collapse to one key, so a plan path could resolve to the OTHER
      // file's tree entry on both sides and carry its clean verdict over an
      // edited file. Unusable beats wrong — the caller degrades to full.
      // デコード後のパスにある U+FFFD は、このテストのように置換文字を元から含む名前か、不正なバイトをデコードで置換した名前か判別できない。
      // 二つのキーが一つになると、計画のパスが両側で別ファイルのツリーエントリを返し、変更されたファイルに問題なしの判定を移し得る。
      // 誤った結果を使わず、呼び出し側が全範囲へ戻す。
      const mangled = 'a\uFFFD.ts';
      writeFileSync(join(repo, mangled), 'A\n');
      git('add', '-A');
      git('commit', '-q', '--no-verify', '-m', 'replacement-char name');
      const sha = git('rev-parse', 'HEAD');
      expect(blobsAt(repo, sha, [mangled])).toBeNull();
      expect(blobPairs(repo, sha, sha, [mangled])).toBeNull();
    },
  );
});

// 【補足】キャッシュ（信頼できない入力）から読んだ値の検証。正しい形は往復で同じ値になり、欠損・型違い・null は null を返す。
describe('readFileVerdicts', () => {
  it('round-trips a valid map and rejects every malformation', () => {
    const good = { 'a.ts': { base: 'b1', head: 'h1' } };
    expect(readFileVerdicts(good)).toEqual(good);
    for (const bad of [
      null,
      'nope',
      { 'a.ts': { base: 'b1' } },
      { 'a.ts': { base: 1, head: 'h' } },
      { 'a.ts': null },
    ]) {
      expect(readFileVerdicts(bad)).toBeNull();
    }
  });
});

// 【補足】記録済みの組と現在の組を比較し、判定を引き継げない（再レビューが必要な）パスだけを返すことを検証する。
describe('changedPairs', () => {
  const recorded = {
    'same.ts': { base: 'b1', head: 'h1' },
    'moved-base.ts': { base: 'b2', head: 'h2' },
    'moved-head.ts': { base: 'b3', head: 'h3' },
  };
  it('flags a moved base, a moved head, and an unrecorded path; keeps identical pairs', () => {
    const current = {
      'same.ts': { base: 'b1', head: 'h1' },
      'moved-base.ts': { base: 'bX', head: 'h2' },
      'moved-head.ts': { base: 'b3', head: 'hX' },
      'new.ts': { base: NO_BLOB, head: 'h4' },
    };
    expect(
      changedPairs(recorded, current, [
        'same.ts',
        'moved-base.ts',
        'moved-head.ts',
        'new.ts',
      ]),
    ).toEqual(['moved-base.ts', 'moved-head.ts', 'new.ts']);
  });

  it('an ABSENT-BASE pair never transfers, identical or not', () => {
    // The rename hole: a pure rename records (absent, blob) for its
    // destination, and a keep-both restructure reproduces the same pair
    // while the file became an all-new addition no round ever read.
    // 名前だけの変更では新パスの組が「ベースに不在、head に blob」になる。
    // 後で旧パスも残す構成に変えると、同じ組のまま、どのラウンドも読んでいない新規ファイルの追加になる。
    const rec = { 'added.ts': { base: NO_BLOB, head: 'h1' } };
    const cur = { 'added.ts': { base: NO_BLOB, head: 'h1' } };
    expect(changedPairs(rec, cur, ['added.ts'])).toEqual(['added.ts']);
  });

  // 【補足】削除（ベースに blob、head に不在）は同じ組なら引き継げる。引き継がないのはベース側が不在の場合だけ。
  it('an identical DELETION pair (blob, NO_BLOB) transfers — only absent-BASE never does', () => {
    const rec = { 'gone.ts': { base: '100644 b1', head: NO_BLOB } };
    const cur = { 'gone.ts': { base: '100644 b1', head: NO_BLOB } };
    expect(changedPairs(rec, cur, ['gone.ts'])).toEqual([]);
  });

  it('an attribute path present on only one side retires every verdict', () => {
    // A plan-set shift between rounds: the current record carries a
    // `dir/.gitattributes` the recorded one never saw. Nothing about `a.ts`
    // moved, and it must still re-enter — an attribute change no round read.
    // ラウンド間で計画の集合が変わり、以前の記録になかった dir/.gitattributes が現在の記録にある。
    // a.ts 自体に変更がなくても、未確認の属性変更なので再び対象になる。
    const pair = { base: '100644 b', head: '100644 h', attrs: 'x' };
    const rec = { 'a.ts': pair };
    const cur = {
      'a.ts': pair,
      'dir/.gitattributes': { base: NO_BLOB, head: '100644 g' },
    };
    expect(changedPairs(rec, cur, ['a.ts'])).toEqual(['a.ts']);
    expect(changedPairs(cur, rec, ['a.ts'])).toEqual(['a.ts']);
  });

  // 【補足】JSON.parse は __proto__ を通常のキーとして作るので、比較側でもプロトタイプ汚染にならず普通のキーとして扱えることを確認する。
  it('a path named __proto__ compares as an ordinary key', () => {
    const rec = JSON.parse(
      '{"__proto__": {"base": "b1", "head": "h1"}}',
    ) as Record<string, { base: string; head: string }>;
    expect(changedPairs(rec, {}, ['__proto__'])).toEqual(['__proto__']);
  });
});
// 【補足】blob が同じでも、未追跡の .gitattributes によって git diff の表示が変わるなら記録も変わる（attrs 成分）ことを検証する。
describe('blobPairs — the rendering the reviewer actually gets', () => {
  it('moves when an UNTRACKED .gitattributes changes how git renders', () => {
    // The two blobs answer "did the content move". They cannot answer "would
    // git render it the same way": a `.gitattributes` that is untracked in
    // the reviewer's checkout governs `git diff` while recording
    // absent-on-both-sides in the trees, so round 1 could read
    // "Binary files … differ", round 2 (same trees, file since removed) full
    // hunks — pairs byte-identical, clean verdict transferred over hunks no
    // round ever read.
    // 二つの blob から分かるのは内容が変わったかで、Git が同じ表示をするかは分からない。
    // 作業ツリーにだけある未追跡の .gitattributes は両ツリーで不在のままでも git diff に効く。
    // 最初はバイナリの差異だけが見え、属性ファイルを消すと同じツリーでも次は全ハンクが見える。
    // 組のバイト列だけなら同じなので、未確認のハンクに問題なしの判定を引き継いでしまう。
    write('x.txt', 'hello\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    const base = git('rev-parse', 'HEAD').trim();

    // Untracked, so it is in NEITHER tree.
    // 未追跡なので、どちらのツリーにも含まれない。
    write('.gitattributes', 'x.txt binary\n');
    const withAttr = blobPairs(repo, base, base, ['x.txt'])!;
    rmSync(join(repo, '.gitattributes'));
    const withoutAttr = blobPairs(repo, base, base, ['x.txt'])!;

    // Same trees, same blobs — and git renders them differently, so the
    // record has to differ.
    // ツリーも blob も同じだが Git の表示が違うので、記録も区別できなければならない。
    expect(withAttr['x.txt'].base).toBe(withoutAttr['x.txt'].base);
    expect(withAttr['x.txt'].head).toBe(withoutAttr['x.txt'].head);
    expect(changedPairs(withAttr, withoutAttr, ['x.txt'])).toContain('x.txt');
  });
});
// 【補足】attrs 成分がキャッシュの往復で失われないこと、および取得失敗（'unanswered'）や UNHASHABLE は
// 自分自身とも一致しない扱い（fail closed）になることを検証する。
describe('the attrs component survives the cache, and fails closed', () => {
  it('round-trips through readFileVerdicts, so a verdict can transfer', () => {
    // The validated reader rebuilt each pair as `{base, head}` and dropped
    // the component `changedPairs` compares — so a record read back from the
    // cache always differed from a freshly computed one, every attrs-bearing
    // file read as changed every round, and no verdict ever transferred. The
    // fold and the comparison were both right; the reader made them inert.
    // 検証付きの読み取り側が各組を base と head だけで作り直し、changedPairs が比較する項目を取り落としていた。
    // キャッシュから戻した記録と新規に計算したものが必ず異なり、属性のあるファイルは毎ラウンド変更扱いで判定を一度も引き継げなかった。
    // 集約と比較は正しくても、読み取り側で意味が失われていた。
    write('x.txt', 'hello\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    const base = git('rev-parse', 'HEAD').trim();

    const fresh = blobPairs(repo, base, base, ['x.txt'])!;
    const roundTripped = readFileVerdicts(JSON.parse(JSON.stringify(fresh)))!;

    expect(roundTripped['x.txt'].attrs).toBe(fresh['x.txt'].attrs);
    expect(changedPairs(roundTripped, fresh, ['x.txt'])).toEqual([]);
  });

  it('never transfers a verdict over a rendering the probe could not report', () => {
    // `renderingAttributes` answers `{}` from a blanket catch when the probe
    // itself fails. Recording nothing for those paths let two rounds whose
    // probes both failed compare `undefined === undefined` — a clean verdict
    // over a rendering neither round certified. The sentinel is never equal,
    // and the COMPARISON is what makes it so: a plain constant equals itself.
    // 属性の取得自体が失敗すると renderingAttributes は catch で空オブジェクトを返す。
    // この場合に何も記録しないと、2回とも失敗したラウンドが undefined 同士で一致し、どちらも確認できなかった表示の判定を引き継いでしまう。
    // そこで特別な値は必ず不一致とする。
    // 通常の定数は自分自身と等しいので、この扱いは比較側が実現する。
    const unanswered = {
      'x.txt': { base: 'b', head: 'h', attrs: 'unanswered' },
    };
    expect(changedPairs(unanswered, unanswered, ['x.txt'])).toEqual(['x.txt']);
  });

  it('never transfers a verdict over a rendering the probe called UNHASHABLE', () => {
    // `renderingAttributes` answers UNHASHABLE for a `diff` attribute spelled
    // `set`/`unset` — `check-attr` reports the state and a driver so named
    // byte-identically, and they render differently — and `blobPairs`
    // records the answer verbatim. It is a plain constant, so left to the
    // string comparison it equalled itself: a repo with `data.bin diff=unset`
    // promoted a clean verdict, the machine-local config then gained
    // `diff.unset.binary`, and after a rebase the verdict transferred over a
    // "Binary files … differ" no round ever read. `local-anchor`'s standard —
    // never equal, not even to itself — applies here too.
    // diff 属性の値が set または unset のとき renderingAttributes は UNHASHABLE を返す。
    // check-attr は属性の状態と同名のドライバーを同じバイト列で報告するが、差分表示は異なる。
    // blobPairs は値をそのまま記録するため、通常の文字列比較では同じ定数同士が一致してしまった。
    // data.bin diff=unset のリポジトリで問題なしの判定を採用後、マシン固有の設定に diff.unset.binary が加わると、リベース後に誰も読んでいないバイナリ差分の表示へ判定を移していた。
    // local-anchor と同様、この値は自分自身とも一致しないと扱う。
    const unhashable = {
      'data.bin': { base: 'b', head: 'h', attrs: UNHASHABLE },
    };
    expect(changedPairs(unhashable, unhashable, ['data.bin'])).toEqual([
      'data.bin',
    ]);

    // …and the real answer, through git: identical trees, identical
    // records, still changed.
    // 実際の Git を通した結果でも、ツリーと記録がともに同じであっても変更として扱う。
    write('data.bin', 'payload\n');
    write('.gitattributes', 'data.bin diff=unset\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    const recorded = blobPairs(repo, base, base, ['data.bin'])!;
    expect(recorded['data.bin'].attrs).toBe(UNHASHABLE);
    const roundTripped = readFileVerdicts(
      JSON.parse(JSON.stringify(recorded)),
    )!;
    expect(changedPairs(roundTripped, recorded, ['data.bin'])).toEqual([
      'data.bin',
    ]);
  });
});
