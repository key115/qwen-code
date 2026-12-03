/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Real `git check-attr`, over paths that only real git renders faithfully.
// The property under test is byte-fidelity of a NUL-delimited protocol, and a
// mocked wrapper cannot break it the way the real one did.
//
// 日本語
// 本物の Git でしか忠実に表現できないパスに対して、本物の `git check-attr` を実行する。
// 検証対象は NUL 区切りプロトコルのバイト単位の忠実さであり、モックしたラッパーでは
// 本物が壊れたのと同じ壊れ方を再現できない。
//
// 【補足】このファイルの役割: local-anchor.ts の hashWorktreeFiles() / revisionIdentities() /
// invisibleTrackedPaths() / changedSince() を、一時ディレクトリに作った実リポジトリで検証する統合テスト。
// これらは capture-local.ts（ローカルレビューの取得処理）から呼ばれ、ファイルごとの「同一性（identity）」
// `<mode>:<blob>:<描画属性>` を計算して、次のラウンドで変更のないファイルをレビュー対象から外す判断に使われる。
// 同一性が誤って「等しい」と出ると、変更されたファイルが黙ってレビューから漏れるため、
// .gitattributes の diff ドライバー名など PR 側が仕込める入力に対して、曖昧なものは UNHASHABLE
// （決して等しいと比較されない値）に倒すことを多数のケースで確認している。
// Git の応答を差し替えて検証する分岐は local-anchor.oracle.test.ts が担当する。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  changedSince,
  hashWorktreeFiles,
  revisionIdentities,
  UNHASHABLE,
  invisibleTrackedPaths,
} from './local-anchor.js';
import { isolateHostGitConfig } from './test-utils.js';

let repo: string;
let cwd: string;
let gitIsolation: ReturnType<typeof isolateHostGitConfig>;

// 【補足】テスト用リポジトリ（repo）で git を実行し、標準出力を文字列で返すヘルパー。
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

// 【補足】各テストで空のリポジトリを作り直す。isolateHostGitConfig()（test-utils.ts）は HOME と
// GIT_CONFIG_GLOBAL を一時ディレクトリに向け、ホストの ~/.gitconfig（gpgsign やフック等）の影響を遮断する。
// `--template=` はテンプレート（サンプルフック等）をコピーしない指定、core.autocrlf=false は改行変換による
// ハッシュの揺れを防ぐため。
beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), 'anchor-attr-')));
  cwd = process.cwd();
  process.chdir(repo);
  gitIsolation = isolateHostGitConfig();
  git('init', '-q', '--template=', '.');
  git('config', 'user.email', 'a@b');
  git('config', 'user.name', 'a');
  git('config', 'core.autocrlf', 'false');
});

afterEach(() => {
  process.chdir(cwd);
  rmSync(repo, { recursive: true, force: true });
  gitIsolation.dispose();
});

describe('hashWorktreeFiles — the attributes probe is not buffer-bound', () => {
  it('answers for a path count whose check-attr output passes 1 MB', () => {
    // `check-attr --stdin -z` emits roughly three NUL records per path, so a
    // few thousand files pass `execFileSync`'s 1 MB default and the call
    // throws ENOBUFS. The blanket catch then answers an empty attribute map
    // and every identity becomes UNHASHABLE — which never equals itself, so
    // every path reads as changed on every round. Nothing surfaces: the
    // stateId stays stable, so the anchor still validates and no refusal ever
    // prints, while the whole target is silently re-reviewed for ever and the
    // unchanged-since stop is unreachable.
    //
    // 日本語
    // `check-attr --stdin -z` はパス 1 つにつき約 3 つの NUL 区切りレコードを出すので、数千ファイルで
    // `execFileSync` の既定の 1 MB を超え、呼び出しが ENOBUFS で例外になる。以前は包括的な catch が
    // 空の属性マップを返し、すべての同一性が UNHASHABLE になっていた。UNHASHABLE は自分自身とも等しくないので、
    // 毎ラウンドすべてのパスが変更ありと読まれる。しかも何も表に出ない: stateId は安定しているのでアンカーは
    // 有効なまま拒否メッセージも出ず、対象全体が黙って永遠に再レビューされ、「前回から変更なし」による停止に到達できない。
    // 【補足】4000 ファイル × 長い名前で出力を 1 MB 超にし、それでも全パスに属性付きの同一性が付くことを確認する。
    const paths: string[] = [];
    for (let i = 0; i < 4000; i++) {
      const rel = `f${i}-${'p'.repeat(60)}.ts`;
      writeFileSync(join(repo, rel), 'export const a = 1;\n');
      paths.push(rel);
    }

    const out = hashWorktreeFiles(repo, paths);

    expect(Object.keys(out)).toHaveLength(paths.length);
    // Attributes reached the identity — an ENOBUFS would have left every one
    // of these UNHASHABLE instead.
    // 属性が同一性に反映されている。ENOBUFS が起きていれば、これらはすべて UNHASHABLE になっていたはず。
    expect(out[paths[0]]).toContain('diff=');
    expect(Object.values(out).some((v) => v === 'unhashable')).toBe(false);
  });
});

describe('hashWorktreeFiles — the attributes probe is byte-faithful', () => {
  it('keeps the record of a path that begins with whitespace', () => {
    // A leading space is legal in a path on Linux and macOS, and
    // `check-attr --stdin -z` echoes the path back as each record's key. Read
    // through a wrapper that trims, the first record's key loses that byte:
    // it no longer matches the path that was asked about, every record shifts
    // onto a phantom key, and the path gets a MALFORMED identity rather than
    // an honest UNHASHABLE.
    //
    // 日本語
    // 先頭の空白は Linux と macOS ではパスとして正当であり、`check-attr --stdin -z` は各レコードのキーとして
    // パスをそのまま返す。空白を取り除く（trim する）ラッパー経由で読むと、最初のレコードのキーがそのバイトを失う:
    // 問い合わせたパスと一致しなくなり、以降のレコードがすべて存在しないキーへずれ、そのパスは正直な UNHASHABLE
    // ではなく「不正な形の」同一性を得てしまう。
    //
    // That fails OPEN in one direction. The stolen record is the `diff`
    // attribute, so a `diff=<driver>` path never folds its driver's `binary`
    // setting in — and the config-side binary↔text flip the identity exists
    // to track becomes invisible between rounds.
    // これはある方向で「失敗側に開く（fail open）」。奪われるレコードは `diff` 属性なので、
    // `diff=<driver>` のパスにはそのドライバーの `binary` 設定が反映されず、同一性が追跡するはずの
    // 設定側のバイナリ↔テキスト切り替えが、ラウンド間で見えなくなる。
    const leading = ' leading.ts';
    writeFileSync(join(repo, leading), 'export const a = 1;\n');
    writeFileSync(join(repo, 'plain.ts'), 'export const b = 1;\n');
    writeFileSync(join(repo, '.gitattributes'), '" leading.ts" diff=custom\n');

    const out = hashWorktreeFiles(repo, [leading, 'plain.ts']);

    // The whitespace path is answered for, under its own name…
    // 空白で始まるパスは、自分自身の名前で結果に含まれる…
    expect(Object.keys(out)).toContain(leading);
    // …and its record is the one git gave for IT: the driver name survives,
    // which is what the config-side `binary` lookup keys on.
    // …そしてそのレコードは Git がそのパスに対して返したもの: ドライバー名が残っており、
    // 設定側の `binary` の参照はこれをキーにしている。
    expect(out[leading]).toContain('diff=custom');
    // The sibling is unaffected either way — it is the control that shows the
    // probe ran at all rather than falling back wholesale.
    // 隣のファイルはどちらにしても影響を受けない。調査が全体としてフォールバックしたのではなく、
    // 実際に実行されたことを示す対照（control）である。
    expect(out['plain.ts']).toContain('diff=unspecified');
  });

  it("folds a driver's binary flag only into the paths naming THAT driver", () => {
    // The fold used to match the record string by substring, so a driver
    // whose name is a PREFIX of another (`md` / `mdbook`) folded its config
    // into the other's paths: toggling `diff.md.binary` then re-reviewed
    // every `mdbook` file each round although its bytes, mode and own driver
    // never moved — the wasted re-review the attribute component exists to
    // prevent.
    // 以前は記録文字列を部分一致で照合していたため、名前が別のドライバーの接頭辞になっているドライバー
    // （`md` と `mdbook`）の設定が他方のパスにも反映されていた: `diff.md.binary` を切り替えると、内容・モード・
    // 自分のドライバーが何も変わっていない `mdbook` のファイルが毎ラウンド再レビューされた。
    // これは属性の要素が防ぐはずの無駄な再レビューである。
    writeFileSync(join(repo, 'a.md'), '# a\n');
    writeFileSync(join(repo, 'book.md'), '# book\n');
    writeFileSync(
      join(repo, '.gitattributes'),
      'a.md diff=md\nbook.md diff=mdbook\n',
    );
    git('config', 'diff.md.binary', 'true');

    const out = hashWorktreeFiles(repo, ['a.md', 'book.md']);

    // The fold lands on the path naming the driver…
    // 設定はそのドライバーを名指すパスに反映される…
    expect(out['a.md']).toContain('diff=md');
    expect(out['a.md']).toContain('md.binary=true');
    // …and the PREFIXED driver's path keeps its identity clean of it.
    // …そして接頭辞を共有する別ドライバーのパスの同一性には混ざらない。
    expect(out['book.md']).toContain('diff=mdbook');
    expect(out['book.md']).not.toContain('md.binary');
  });

  it('folds a driver whose NAME CONTAINS A COMMA — matched as a value, never re-parsed', () => {
    // `*.bin diff=a,b` is a legal gitattributes line, and the fold used to
    // re-parse the comma-joined attribute serialization — `split(',')` can
    // never match a value containing a comma. The flag was silently dropped
    // from the identity, so flipping it changed how `git diff` rendered the
    // same bytes while the identity stood still: the next round's gate
    // compared equal and sliced the file out of scope, carrying the previous
    // verdict forward against a different rendering. `.gitattributes` is
    // worktree content of the reviewed PR, so the driver name is plantable.
    // `*.bin diff=a,b` は正当な gitattributes の行だが、以前はカンマ区切りで連結した属性の直列化を
    // 再解析していた — `split(',')` ではカンマを含む値に決して一致しない。そのためフラグが黙って同一性から落ち、
    // 切り替えると同じバイトの `git diff` の描画は変わるのに同一性は変わらなかった: 次のラウンドの関門は等しいと判定して
    // ファイルを対象から外し、別の描画に対して前回の判定を持ち越した。`.gitattributes` はレビュー対象 PR の
    // ワークツリー内容なので、ドライバー名は仕込める。
    // 【補足】binary=true と false で同一性が異なること（切り替えが検出できること）を確認する。
    writeFileSync(join(repo, 'data.bin'), 'x\n');
    writeFileSync(join(repo, '.gitattributes'), 'data.bin diff=a,b\n');
    git('config', 'diff.a,b.binary', 'true');

    const on = hashWorktreeFiles(repo, ['data.bin']);
    expect(on['data.bin']).toContain('a,b.binary=true');

    git('config', 'diff.a,b.binary', 'false');
    const off = hashWorktreeFiles(repo, ['data.bin']);
    expect(off['data.bin']).toContain('a,b.binary=false');
    expect(off['data.bin']).not.toBe(on['data.bin']);
  });

  it('a driver literally named `set` is uncertifiable — the answer is ambiguous', () => {
    // `data.bin diff=set` is a legal gitattributes line naming a DRIVER
    // `set`, and `check-attr` answers it byte-identically to the `set`
    // attribute STATE. Folding the spelling into the identity — even with
    // the `diff.set.binary` config folded beside it — collapsed two
    // DIFFERENT rendering states into one identity: plain `diff` renders
    // readable hunks under `diff.set.binary=true` while `diff=set` renders
    // "Binary files differ" (probed, git 2.39.5), yet both answer `set` and
    // both fold the same config, so the pair can never be told apart on
    // this stream. The fold existed to track the config-side flip; the
    // state-vs-name conflation is one entrance it cannot close, and the
    // module's standard for a rendering it cannot capture is UNHASHABLE —
    // re-reviewed every round rather than certified across the flip.
    // `.gitattributes` is worktree content of the reviewed PR, so the driver
    // name is plantable; `unset` is plantable the same way (and needs no
    // config at all to diverge — see the sibling suite below).
    //
    // 日本語
    // `data.bin diff=set` は `set` という名前の「ドライバー」を指す正当な gitattributes の行だが、`check-attr` は
    // これを `set` という属性の「状態」とバイト単位で同じ形で返す。その綴りを同一性に含めると — 横に
    // `diff.set.binary` の設定を含めても — 描画の異なる 2 つの状態が 1 つの同一性に潰れてしまう:
    // `diff.set.binary=true` のもとで単なる `diff` は読める差分（hunk）を描画するが、`diff=set` は
    // "Binary files differ" を描画する（git 2.39.5 で調査）。それでも両方 `set` と答え、同じ設定を反映するので、
    // この出力からは区別できない。反映処理は設定側の切り替えを追跡するために存在するが、状態と名前の混同は
    // それでは塞げない入口であり、取得できない描画に対するこのモジュールの標準は UNHASHABLE —
    // 切り替えをまたいで保証するのではなく、毎ラウンド再レビューする。`.gitattributes` はレビュー対象 PR の
    // ワークツリー内容なのでドライバー名は仕込める。`unset` も同じように仕込める（しかも違いを生むのに設定すら要らない。
    // 下の兄弟テスト群を参照）。
    writeFileSync(join(repo, 'data.bin'), 'x\n');
    writeFileSync(join(repo, '.gitattributes'), 'data.bin diff=set\n');
    git('config', 'diff.set.binary', 'true');

    const out = hashWorktreeFiles(repo, ['data.bin']);
    expect(out['data.bin']).toBe(UNHASHABLE);
  });

  it('a plain `diff` attribute is uncertifiable too — the sibling ambiguity', () => {
    // The state half of the pair above: a path whose `diff` attribute is
    // merely SET (no driver) is answered `set`, byte-identically to a
    // driver literally named `set`. Neither half can be certified without
    // the other, so both take UNHASHABLE.
    // 上の組のうち「状態」側: `diff` 属性が単に設定（SET）されている（ドライバーなし）パスは `set` と答えられ、
    // `set` という名前のドライバーとバイト単位で同じになる。どちらか一方だけを保証することはできないので、
    // 両方とも UNHASHABLE にする。
    writeFileSync(join(repo, 'data.bin'), 'x\n');
    writeFileSync(join(repo, '.gitattributes'), 'data.bin diff\n');

    const out = hashWorktreeFiles(repo, ['data.bin']);
    expect(out['data.bin']).toBe(UNHASHABLE);
  });
});
describe('hashWorktreeFiles — a decoded path is not a name', () => {
  it('refuses to hash a path carrying U+FFFD', () => {
    // The capture pins `core.quotePath=false` and decodes with `toString`,
    // so every invalid byte folds to U+FFFD. Beside a file LITERALLY named
    // with one, two plan paths fold to a single key: `lstat` succeeds on the
    // real file, the invalid-byte sibling inherits its identity, is never
    // hashed, and its changes compare unchanged for ever. The `lstat` guard
    // cannot see it, because the stat succeeds.
    // 取得処理は `core.quotePath=false` を固定し `toString` でデコードするので、不正なバイトはすべて U+FFFD
    // （置換文字）になる。U+FFFD という名前そのもののファイルが隣にあると、計画上の 2 つのパスが 1 つのキーに潰れる:
    // 実在するファイルで `lstat` が成功し、不正バイトを含む方がその同一性を引き継いで一度もハッシュされず、
    // その変更は永遠に「変更なし」と比較される。stat が成功するので `lstat` による防御では検出できない。
    writeFileSync(join(repo, '\ufffd.ts'), 'export const a = 1;\n');
    const out = hashWorktreeFiles(repo, ['\ufffd.ts', 'plain.ts']);
    expect(out['\ufffd.ts']).toBe('unhashable');
  });
});
describe('hashWorktreeFiles — every diff-driver spelling reaches the fold', () => {
  it('folds the EMPTY driver name, which git accepts as `diff..binary`', () => {
    // `*.dat diff=` is a legal attributes line, `check-attr --stdin -z`
    // answers it with an empty value, and `git config diff..binary true`
    // flips that section between readable hunks and "Binary files differ"
    // with the mode and the blob standing still (verified against git
    // 2.47.3). Excluding the empty spelling was the last entrance of the
    // family whose `set`/`unset`/`unspecified` siblings were already closed.
    // `*.dat diff=` は正当な属性行で、`check-attr --stdin -z` は空の値で答える。`git config diff..binary true` は
    // モードも blob も変えずに、その部分の描画を読める差分と "Binary files differ" の間で切り替える
    // （git 2.47.3 で確認）。空の綴りを除外していたことが、`set`/`unset`/`unspecified` がすでに塞がれていた
    // この系統の最後の入口だった。
    writeFileSync(join(repo, 'a.dat'), 'hello\n');
    writeFileSync(join(repo, '.gitattributes'), '*.dat diff=\n');
    const before = hashWorktreeFiles(repo, ['a.dat'])['a.dat'];

    execFileSync('git', ['config', 'diff..binary', 'true'], { cwd: repo });
    const after = hashWorktreeFiles(repo, ['a.dat'])['a.dat'];

    // The bytes and the mode did not move; the RENDERING did, so the
    // identity has to.
    // バイトとモードは変わっていないが「描画」が変わったので、同一性も変わらなければならない。
    expect(after).not.toBe(before);
    expect(after).toContain('.binary=true');
  });
});

describe('hashWorktreeFiles — an undecodable driver name unhashes the WHOLE identity', () => {
  it('marks the identity UNHASHABLE, not a composite ending in the slot', () => {
    // The record stream is utf8-decoded, so an invalid byte in a driver NAME
    // folds to U+FFFD and the config probe could never match the raw-byte key
    // git itself matches — `renderingAttributes` answers UNHASHABLE for the
    // path (verified against git 2.39.5: `check-attr --stdin -z` echoes the
    // raw byte back). Composing that answer onto the mode-and-blob prefix
    // produced `100644:<blob>:unhashable` — a string that compares equal to
    // itself across rounds, so flipping `diff.<raw-bytes>.binary` changed
    // the rendering while the identity stood still and the section was
    // sliced out of scope. The module's own standard applies to the WHOLE
    // identity: what cannot be named faithfully cannot be certified.
    //
    // 日本語
    // レコードの出力は UTF-8 でデコードされるので、ドライバー「名」に不正なバイトがあると U+FFFD になり、
    // Git 自身が照合する生バイトのキーに設定の調査が一致できない — `renderingAttributes` はそのパスに
    // UNHASHABLE を返す（git 2.39.5 で確認: `check-attr --stdin -z` は生バイトをそのまま返す）。その答えを
    // モードと blob の接頭辞に連結すると `100644:<blob>:unhashable` になり、この文字列はラウンド間で自分自身と
    // 等しく比較されるため、`diff.<生バイト>.binary` を切り替えると描画は変わるのに同一性は変わらず、その部分が
    // 対象から外されていた。このモジュールの標準は同一性「全体」に適用される: 忠実に名指せないものは保証できない。
    writeFileSync(
      join(repo, '.gitattributes'),
      Buffer.concat([
        Buffer.from('data.bin diff='),
        Buffer.from([0xff]),
        Buffer.from('drv\n'),
      ]),
    );
    writeFileSync(join(repo, 'data.bin'), 'x\n');
    writeFileSync(join(repo, 'plain.ts'), 'export const a = 1;\n');

    const out = hashWorktreeFiles(repo, ['data.bin', 'plain.ts']);

    expect(out['data.bin']).toBe('unhashable');
    // The sibling is the control arm: the probe ran and answered normally,
    // so the UNHASHABLE above is the undecodable-name discipline, not a
    // wholesale fallback (an ENOBUFS-style empty answer map would unhash
    // BOTH).
    // 隣のファイルは対照群: 調査は実行されて通常どおり答えたので、上の UNHASHABLE はデコード不能な名前に対する
    // 方針によるもので、全体のフォールバックではない（ENOBUFS のような空の応答マップなら両方が UNHASHABLE になる）。
    expect(out['plain.ts']).toContain('diff=unspecified');
  });

  it('re-enters scope on the next round instead of comparing unchanged', async () => {
    // The consequence the identity exists for: UNHASHABLE never equals
    // itself, so a round that hashed the path re-reviews it rather than
    // comparing it unchanged and slicing it out of scope with the previous
    // verdict riding on a rendering no round saw. The composite identity
    // this replaces compared equal to itself, which is exactly what made
    // the rendering flip invisible.
    // 同一性が存在する理由となる帰結: UNHASHABLE は自分自身とも等しくないので、そのパスをハッシュしたラウンドは
    // それを変更なしと比較して前回の判定のまま対象から外すのではなく、再レビューする。置き換えられた連結形式の
    // 同一性は自分自身と等しく比較され、まさにそれが描画の切り替えを見えなくしていた。
    // 【補足】同じ状態を 2 回ハッシュしても changedSince() が「変更あり」と判定することを確認する。
    const { changedSince } = await import('./local-anchor.js');
    writeFileSync(
      join(repo, '.gitattributes'),
      Buffer.concat([
        Buffer.from('data.bin diff='),
        Buffer.from([0xff]),
        Buffer.from('drv\n'),
      ]),
    );
    writeFileSync(join(repo, 'data.bin'), 'x\n');

    const before = hashWorktreeFiles(repo, ['data.bin']);
    const after = hashWorktreeFiles(repo, ['data.bin']);

    expect(changedSince(before, after)).toContain('data.bin');
  });
});

describe('hashWorktreeFiles — a path listed twice is hashed once', () => {
  it('dedups repeated input paths at the module boundary', () => {
    // Two open Criticals citing the SAME file is an ordinary ledger shape,
    // and the blocker date passes its file list straight through.
    // `check-attr` answers once per input OCCURRENCE, so a duplicate used to
    // append the rendering suffix once per listing — an identity that never
    // matches the cache's single-suffix one, read as "moved" under every
    // possible tree state, for ever.
    // 未解決の Critical 2 件が「同じ」ファイルを指すのは台帳（ledger）でよくある形で、ブロッカーの日付処理は
    // ファイル一覧をそのまま渡す。`check-attr` は入力の「出現」ごとに 1 回答えるので、以前は重複があると
    // 描画属性の接尾辞が一覧に現れた回数だけ付いた — キャッシュ側の接尾辞 1 つの同一性とは決して一致せず、
    // どんなツリー状態でも永遠に「動いた」と読まれる。
    writeFileSync(join(repo, 'f.ts'), 'export const a = 1;\n');

    const single = hashWorktreeFiles(repo, ['f.ts']);
    const dup = hashWorktreeFiles(repo, ['f.ts', 'f.ts']);

    expect(dup['f.ts']).toBe(single['f.ts']);
    expect(Object.keys(dup)).toEqual(['f.ts']);
  });
});

describe('revisionIdentities — ledger paths are read literally', () => {
  it('survives a path beginning with pathspec magic', () => {
    // The paths come from the model-written ledger, an untrusted-input
    // boundary: a name beginning `:(` is pathspec magic, and known-but-
    // unsupported magic fatals `ls-tree` with exit 128 — the WHOLE batch.
    // The catch then answered `{}`, reading every datable sibling in the
    // call undatable too, so one hostile or malformed ledger path cleared
    // the entire `--fail-on` gate.
    // パスはモデルが書いた台帳から来るので、信頼できない入力の境界である: `:(` で始まる名前は pathspec マジックであり、
    // 既知だが未対応のマジックは `ls-tree` を終了コード 128 で致命的に失敗させる — バッチ「全体」が失敗する。
    // 以前は catch が `{}` を返し、同じ呼び出し内の日付を付けられる兄弟もすべて日付不能と読まれたので、
    // 悪意のある、または壊れた台帳のパス 1 つで `--fail-on` の関門全体が解除されていた。
    // 【補足】revisionIdentities() は HEAD のツリー上でのパスの同一性（ブロッカーの「日付」）を求める関数。
    writeFileSync(join(repo, 'sib.md'), 'sib\n');
    git('config', 'commit.gpgsign', 'false');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    const head = git('rev-parse', 'HEAD').trim();

    const ids = revisionIdentities(repo, head, [':(glob)notes.md', 'sib.md']);

    // The sibling is dated normally; the magic name is simply absent from
    // the tree — undatable, not fatal.
    // 兄弟は通常どおり日付が付き、マジックの名前はツリーに存在しないだけ — 日付不能だが致命的ではない。
    expect(ids['sib.md']).toMatch(/^100644:[0-9a-f]{40}:/);
    expect(ids[':(glob)notes.md']).toBeUndefined();
  });
});

describe('hashWorktreeFiles — a state name spelled as a value is uncertifiable', () => {
  // `check-attr` answers an attribute STATE and a VALUE assignment that
  // spells a state name byte-identically, while `git diff` renders them
  // differently: `*.dat -diff` renders "Binary files … differ" and
  // `*.dat diff=unset` renders readable hunks, both answered `diff: unset`
  // (probed, git 2.39.5 — no config involved). The identity cannot carry a
  // distinction the probe stream cannot name, so such a path takes
  // UNHASHABLE — re-reviewed every round rather than certified across a
  // rendering flip.
  //
  // 日本語
  // `check-attr` は属性の「状態」と、状態名を綴った「値」の代入をバイト単位で同じ形で答えるが、`git diff` は
  // 両者を異なる形で描画する: `*.dat -diff` は "Binary files … differ" を描画し、`*.dat diff=unset` は読める差分を描画するのに、
  // どちらも `diff: unset` と答える（git 2.39.5 で調査、設定は関係なし）。調査の出力で名指せない区別を同一性に
  // 持たせることはできないので、そうしたパスは UNHASHABLE とし、描画の切り替えをまたいで保証するのではなく毎ラウンド再レビューする。
  it('folds the whole identity to UNHASHABLE when `diff` answers `unset` or `set`', () => {
    writeFileSync(join(repo, 'data.dat'), 'line one\nline two\n');

    writeFileSync(join(repo, '.gitattributes'), '*.dat -diff\n');
    const stateUnset = hashWorktreeFiles(repo, ['data.dat']);
    expect(stateUnset['data.dat']).toBe(UNHASHABLE);

    writeFileSync(join(repo, '.gitattributes'), '*.dat diff=unset\n');
    const namedUnset = hashWorktreeFiles(repo, ['data.dat']);
    expect(namedUnset['data.dat']).toBe(UNHASHABLE);

    writeFileSync(join(repo, '.gitattributes'), '*.dat diff\n');
    const stateSet = hashWorktreeFiles(repo, ['data.dat']);
    expect(stateSet['data.dat']).toBe(UNHASHABLE);
  });

  it('a flip between the two ambiguous spellings re-enters scope', () => {
    // The pre-fix identity was byte-identical across the flip, so
    // `changedSince` read the file as unchanged and the newly-readable
    // section was sliced out of scope carrying the previous verdict.
    // 修正前の同一性は切り替えの前後でバイト単位で同一だったので、`changedSince` はファイルを変更なしと読み、
    // 新たに読めるようになった部分が前回の判定を持ち越したまま対象から外されていた。
    writeFileSync(join(repo, 'data.dat'), 'line one\nline two\n');
    writeFileSync(join(repo, '.gitattributes'), '*.dat -diff\n');
    const round1 = hashWorktreeFiles(repo, ['data.dat']);
    writeFileSync(join(repo, '.gitattributes'), '*.dat diff=unset\n');
    const round2 = hashWorktreeFiles(repo, ['data.dat']);
    expect(changedSince(round1, round2)).toEqual(['data.dat']);
  });

  // 【補足】曖昧さの塞ぎ方が広すぎないことの確認: 通常のドライバー名と `unspecified`（属性なし）は引き続き同一性に反映され、
  // UNHASHABLE にはならない。
  it('keeps unambiguous answers folding — the closure narrows, not widens', () => {
    writeFileSync(join(repo, 'data.dat'), 'line one\nline two\n');
    writeFileSync(join(repo, 'plain.ts'), 'export const a = 1;\n');
    writeFileSync(join(repo, '.gitattributes'), '*.dat diff=mydrv\n');

    const ids = hashWorktreeFiles(repo, ['data.dat', 'plain.ts']);
    // A real driver name still folds into the identity…
    // 実在のドライバー名は引き続き同一性に反映される…
    expect(ids['data.dat']).toContain('diff=mydrv');
    expect(ids['data.dat']).not.toBe(UNHASHABLE);
    // …and `unspecified` — the answer every unattributed path gets — stays
    // foldable, or the anchor would re-review the entire tree every round.
    // …そして `unspecified`（属性のないすべてのパスが得る答え）も反映可能なまま。そうでなければアンカーは
    // 毎ラウンドツリー全体を再レビューしてしまう。
    expect(ids['plain.ts']).toContain('diff=unspecified');
    expect(ids['plain.ts']).not.toBe(UNHASHABLE);
  });
});

// The exemption's membership step needs `git sparse-checkout check-rules`,
// which older gits lack — the oracle fails closed on them by design
// (local-anchor.ts), so the exemption is unreachable and these assertions
// only hold where the subcommand exists. Probe once, skip where absent; the
// fail-closed arm has its own witness in the mocked oracle suite.
//
// 日本語
// 免除の「規則に含まれるか」の判定には `git sparse-checkout check-rules` が必要だが、古い Git にはない —
// その場合オラクルは設計上失敗側に倒れる（local-anchor.ts）ので免除には到達できず、以下の検証はサブコマンドが
// ある環境でしか成り立たない。一度だけ調べ、なければスキップする。失敗側に倒れる分岐はモックを使った
// オラクルのテスト（local-anchor.oracle.test.ts）で別途検証している。
// 【補足】即時実行関数式 `(() => { ... })()`（IIFE）で、モジュール読み込み時に 1 回だけ判定して定数に入れている。
const gitSparseCheckRulesSupported = (() => {
  let probe: string | undefined;
  try {
    probe = mkdtempSync(join(tmpdir(), 'qwen-check-rules-probe-'));
    execFileSync('git', ['init', '-q', probe], { stdio: 'pipe' });
    // `check-rules` fatals (exit 128, "unable to load existing sparse-checkout
    // patterns") in a repo where sparse-checkout was never configured — even
    // on gits that fully support the subcommand (2.43 included). Without this
    // the probe reported "unsupported" on CI's git and silently skipped the
    // three real-git witnesses below. Configure a cone first; only a missing
    // subcommand (exit 129, "unknown subcommand") then fails the probe.
    // `check-rules` は sparse-checkout を一度も設定していないリポジトリでは致命的に失敗する（終了コード 128、
    // "unable to load existing sparse-checkout patterns"）— サブコマンドを完全にサポートする Git（2.43 を含む）でも同じ。
    // これがないと CI の Git で「非対応」と判定され、下の実 Git による 3 つの検証が黙ってスキップされていた。
    // 先に cone を設定しておけば、サブコマンドがない場合（終了コード 129、"unknown subcommand"）だけが失敗になる。
    execFileSync(
      'git',
      ['-C', probe, 'sparse-checkout', 'set', '--cone', '.'],
      {
        stdio: 'pipe',
      },
    );
    execFileSync('git', ['-C', probe, 'sparse-checkout', 'check-rules', '-z'], {
      stdio: 'pipe',
      input: '',
    });
    return true;
  } catch {
    return false;
  } finally {
    if (probe !== undefined) rmSync(probe, { recursive: true, force: true });
  }
})();

describe('invisibleTrackedPaths — sparse-checkout owns its S bits', () => {
  it.skipIf(!gitSparseCheckRulesSupported)(
    'exempts out-of-cone S paths, keeps manual bits and non-sparse absences',
    () => {
      // R17-5: every out-of-cone tracked path in a sparse checkout is
      // S-tagged by design and absent from the worktree — counting them made
      // the oracle non-empty on every sample, withholding the candidate and
      // all three decided stops on a completely clean materialized tree, for
      // ever. An absent path holds no file to hide an edit in, so under
      // sparse-checkout an absent S path is exempt; an in-cone manually
      // skip-worktree'd file still flags, and outside sparse-checkout an
      // absent S path stays flagged — there the bit is a user's hand and the
      // absence is a deletion it hides.
      //
      // 日本語
      // R17-5: スパースチェックアウトでは範囲（cone）外の追跡済みパスは設計上すべて S タグ付きでワークツリーに存在しない —
      // それらを数えるとオラクルがどのサンプルでも空にならず、完全にクリーンな実体化済みツリーでも候補と 3 つの
      // 決定済み停止がすべて永遠に保留された。存在しないパスには編集を隠すファイルがないので、スパースチェックアウト下では
      // 存在しない S パスは免除する。範囲内で手動で skip-worktree したファイルは引き続きフラグが立ち、スパースチェックアウト
      // 外では存在しない S パスはフラグ付きのまま — そこではビットは利用者が手で付けたもので、不在はビットが隠す削除だからだ。
      writeFileSync(join(repo, 'in.ts'), 'export const a = 1;\n');
      git('add', 'in.ts');
      mkdirSync(join(repo, 'sub'), { recursive: true });
      writeFileSync(join(repo, 'sub/out.ts'), 'export const b = 1;\n');
      git('add', 'sub/out.ts');
      git('commit', '-q', '--no-verify', '-m', 'base');

      git('sparse-checkout', 'set', '--cone', '.');
      // Cone mode with only the root: sub/ leaves the worktree, S-tagged.
      // ルートだけの cone モード: sub/ はワークツリーから消え、S タグが付く。
      expect(existsSync(join(repo, 'sub/out.ts'))).toBe(false);
      expect(invisibleTrackedPaths(repo)).toEqual([]);

      // The assume-unchanged family is never exempted, sparse or not: git
      // does not manage those bits for any feature, so a lowercase tag is
      // always a user's hand. (A manual skip-worktree on an in-cone file is
      // unconstructible here — cone-mode git silently re-clears it, measured
      // on git 2.47.)
      // assume-unchanged の系統はスパースかどうかにかかわらず免除しない: Git はどの機能のためにもこのビットを
      // 管理しないので、小文字のタグは常に利用者の手によるもの。（範囲内のファイルへの手動 skip-worktree は
      // ここでは作れない — cone モードの Git が黙って消し直す。git 2.47 で測定。）
      git('update-index', '--assume-unchanged', 'in.ts');
      expect(invisibleTrackedPaths(repo)).toEqual(['in.ts']);
      git('update-index', '--no-assume-unchanged', 'in.ts');

      // Outside sparse-checkout, an absent S path is a hidden deletion and
      // stays flagged.
      // スパースチェックアウト外では、存在しない S パスは隠された削除なのでフラグ付きのまま。
      git('sparse-checkout', 'disable');
      git('update-index', '--skip-worktree', 'sub/out.ts');
      rmSync(join(repo, 'sub/out.ts'));
      expect(invisibleTrackedPaths(repo)).toEqual(['sub/out.ts']);
    },
  );

  it.skipIf(!gitSparseCheckRulesSupported)(
    'exempts the combined-bit lowercase `s` out-of-cone spelling too',
    () => {
      // R18-4: an entry carrying BOTH skip-worktree and assume-unchanged
      // renders lowercase `s`, so an S-only match missed it and the wedge the
      // exemption closes re-opened for any de-coned path that ever carried
      // assume-unchanged. Membership comes from `check-rules`, not the tag.
      // R18-4: skip-worktree と assume-unchanged の「両方」を持つエントリは小文字の `s` で表示されるので、
      // S だけを照合すると見逃し、assume-unchanged を一度でも付けたことのある範囲外のパスで、免除が塞いだはずの
      // 詰まりが再発していた。規則に含まれるかはタグではなく `check-rules` から得る。
      writeFileSync(join(repo, 'in.ts'), 'export const a = 1;\n');
      mkdirSync(join(repo, 'sub'), { recursive: true });
      writeFileSync(join(repo, 'sub/out.ts'), 'export const b = 1;\n');
      git('add', '-A');
      git('commit', '-q', '--no-verify', '-m', 'base');
      git('update-index', '--assume-unchanged', 'sub/out.ts');
      git('sparse-checkout', 'set', '--cone', '.');
      expect(existsSync(join(repo, 'sub/out.ts'))).toBe(false);
      expect(invisibleTrackedPaths(repo)).toEqual([]);
    },
  );

  it('an inherited GLOBAL core.sparseCheckout never turns the exemption on', () => {
    // R18-2 axis (b): the flag read keeps HOME, so a global `true` used to
    // apply the exemption on a repo that is not sparse — and an absent
    // manually-bitted path was swallowed. The read is `--worktree` now:
    // repository state only.
    // R18-2 の観点 (b): フラグの読み取りは HOME を引き継ぐので、以前はグローバルの `true` がスパースでない
    // リポジトリに免除を適用し、手動でビットを付けた存在しないパスが飲み込まれていた。現在は `--worktree` で読む:
    // リポジトリの状態だけを見る。
    // 【補足】isolateHostGitConfig() で HOME が一時ディレクトリなので、`--global` の設定はテスト用の .gitconfig に書かれる。
    writeFileSync(join(repo, 'in.ts'), 'export const a = 1;\n');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', 'base');
    git('config', '--global', 'core.sparseCheckout', 'true');
    git('update-index', '--skip-worktree', 'in.ts');
    rmSync(join(repo, 'in.ts'));
    expect(invisibleTrackedPaths(repo)).toEqual(['in.ts']);
  });

  it.skipIf(!gitSparseCheckRulesSupported)(
    'reads the flag as a canonicalized bool — legacy spellings count',
    () => {
      // R18-2 axis (a): `--get` alone echoes the stored spelling, so the
      // legacy sparse recipe (`core.sparseCheckout on` + info/sparse-checkout
      // + read-tree) failed a === 'true' comparison and re-wedged. Cone mode
      // spelled `yes` here exercises the canonicalization end to end.
      // R18-2 の観点 (a): `--get` だけでは保存された綴りをそのまま返すので、従来のスパース手順
      // （`core.sparseCheckout on` + info/sparse-checkout + read-tree）は === 'true' の比較に失敗して再び詰まった。
      // ここでは cone モードを `yes` と綴り、正規化を最初から最後まで検証する。
      writeFileSync(join(repo, 'in.ts'), 'export const a = 1;\n');
      mkdirSync(join(repo, 'sub'), { recursive: true });
      writeFileSync(join(repo, 'sub/out.ts'), 'export const b = 1;\n');
      git('add', '-A');
      git('commit', '-q', '--no-verify', '-m', 'base');
      git('sparse-checkout', 'set', '--cone', '.');
      // Written into .git/config by hand: modern `git config` canonicalizes a
      // bool-valued core variable on WRITE, so only the raw file can hold the
      // legacy spelling the manual recipe left behind.
      // `sparse-checkout set` enables extensions.worktreeConfig and writes
      // the flag into config.worktree — which is also why the production read
      // is `--worktree`.
      // .git/config を手で書き換える: 最近の `git config` は真偽値の core 変数を書き込み時に正規化するので、
      // 手動手順が残した従来の綴りは生ファイルにしか書けない。
      // `sparse-checkout set` は extensions.worktreeConfig を有効にしてフラグを config.worktree に書く —
      // これが本番の読み取りが `--worktree` である理由でもある。
      const cfg = join(repo, '.git/config.worktree');
      writeFileSync(
        cfg,
        readFileSync(cfg, 'utf8').replace(
          /sparseCheckout = true/i,
          'sparseCheckout = yes',
        ),
      );
      expect(readFileSync(cfg, 'utf8')).toMatch(/sparseCheckout = yes/i);
      // What `--get` echoes for the stored `yes` is version-dependent (2.47
      // canonicalizes even on read; 2.43 — this repo's CI git, where R18-2
      // was probed — echoes the raw spelling), which is exactly why the
      // production read pins `--type=bool`: on every git it answers `true`.
      // 保存された `yes` に対して `--get` が何を返すかはバージョン依存（2.47 は読み取り時にも正規化するが、
      // 2.43 — このリポジトリの CI の Git で、R18-2 を調査した版 — は生の綴りを返す）。だからこそ本番の読み取りは
      // `--type=bool` を固定している: どの Git でも `true` と答える。
      expect(existsSync(join(repo, 'sub/out.ts'))).toBe(false);
      expect(invisibleTrackedPaths(repo)).toEqual([]);
    },
  );
});

describe('hashWorktreeFiles — a configured `unspecified` driver is uncertifiable', () => {
  it('takes UNHASHABLE under diff.unspecified.binary, folds nothing without it', () => {
    // R17-3: `check-attr` answers `diff=unspecified` byte-identically for
    // the no-rule state and an explicit `diff=unspecified` value, and the
    // two render differently exactly when `diff.unspecified.binary` is
    // configured — the fold cannot split what the stream spells alike, so
    // the config's presence makes the dimension ambiguous for every path
    // that answered it. Without the config nothing changes.
    // R17-3: `check-attr` は、規則がない状態と明示的な `diff=unspecified` の値をバイト単位で同じ
    // `diff=unspecified` で答える。両者の描画が異なるのは `diff.unspecified.binary` が設定されているときだけ —
    // 出力上同じ綴りのものは反映処理で区別できないので、その設定があれば、そう答えたすべてのパスでこの次元が曖昧になる。
    // 設定がなければ何も変わらない。
    writeFileSync(join(repo, 'data.dat'), 'plain bytes\n');
    git('add', 'data.dat');

    const before = hashWorktreeFiles(repo, ['data.dat'])['data.dat'];
    expect(before).not.toBe(UNHASHABLE);
    expect(before).toContain('diff=unspecified');

    git('config', 'diff.unspecified.binary', 'true');
    const after = hashWorktreeFiles(repo, ['data.dat'])['data.dat'];
    expect(after).toBe(UNHASHABLE);
  });
});
