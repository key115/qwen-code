/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, isAbsolute, relative, resolve } from 'node:path';
import {
  skillArgsPath,
  writeSkillArgs,
  clearSkillArgs,
} from './skill-args-file.js';

// 【補足】このファイルの役割: ./skill-args-file.ts の単体テスト。
// skill-args-file は、スキル（例: /review）の呼び出し引数を CLI 起動時にそのままファイルへ書き出し、
// スキルがモデルの書き写し（記憶違いが起きる）に頼らず引数をデータとして読めるようにする仕組み。
// 呼び出し元: ./SkillCommandLoader.ts（スキル起動時に writeSkillArgs / 引数なしなら clearSkillArgs）。
// テストの重点は「内容がバイト単位で一致すること」と「セキュリティ」:
//   - パストラバーサル（スキル名に ../ を含めて任意の場所に書く）を防ぐ
//   - シンボリックリンク攻撃（予め置かれたリンク経由で他ファイルを上書き）を防ぐ
//   - 秘密を含みうるのでファイル権限 0600、セッション ID ごとにディレクトリを分ける
//   - 失敗しても例外を投げず null / false を返す（スキル実行自体は止めない）
// 保存先は「カレントディレクトリ/.qwen/tmp/s-<セッションID>/qwen-skill-args-<スキル名>.txt」の形。

let dir: string;
let cwd: string;

// 【補足】テストごとに一時ディレクトリを作って process.chdir() でそこへ移動する。
// 保存先がカレントディレクトリ基準の .qwen/tmp なので、実際のリポジトリを汚さないための準備。
// afterEach で元のディレクトリに戻してから一時ディレクトリを削除する。
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'skill-args-'));
  cwd = process.cwd();
  process.chdir(dir);
});
afterEach(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

describe('writeSkillArgs', () => {
  it('writes the argument string byte for byte', () => {
    // No trimming, no trailing newline, no quoting. A parser reading the file
    // gets exactly what the user typed — including the whitespace, because
    // `--effort  high` and `--effort high` are the parser's business, not ours.
    //
    // 日本語
    // トリムも末尾改行の追加も引用符付けもしない。ファイルを読むパーサーは、ユーザーが入力したものを
    // 空白も含めてそのまま受け取る。`--effort  high` と `--effort high` の違いをどう扱うかはパーサーの仕事であり、こちらの関知するところではない。
    // 【補足】末尾の `!` は「戻り値は null ではない」と型チェッカーに伝える非 null アサーション（writeSkillArgs は失敗時 null を返す型）。
    const path = writeSkillArgs('review', '6771 --comment --effort high')!;
    expect(readFileSync(path, 'utf8')).toBe('6771 --comment --effort high');
  });

  it('keeps a value that would be mangled by a shell', () => {
    // The whole reason the arguments travel by file rather than as a shell
    // argument: `$(...)`, quotes and newlines survive intact.
    //
    // 日本語
    // 引数をシェル引数ではなくファイルで受け渡す理由そのもの: `$(...)`、引用符、改行がそのまま残る。
    const nasty = '"$(rm -rf /)" \'quoted\'\nsecond line';
    const path = writeSkillArgs('review', nasty)!;
    expect(readFileSync(path, 'utf8')).toBe(nasty);
  });

  it('never lets a skill name escape the temp directory', () => {
    // The name becomes a filename. A skill called `../../etc/passwd` must not be
    // able to choose where the CLI writes — the path is derived from data the
    // skill controls, and that is the whole definition of a traversal.
    //
    // 日本語
    // スキル名はファイル名になる。`../../etc/passwd` という名前のスキルが、CLI の書き込み先を
    // 選べてはならない。パスがスキルの制御するデータから導出されるなら、それがまさにトラバーサル（パス走査攻撃）の定義だ。
    const path = skillArgsPath('../../etc/passwd');

    // The property is not "the string has no dots" — the sanitised name is
    // `.._.._etc_passwd`, and those dots are harmless once the separators are
    // gone. The property is that the *resolved* path is still inside the temp
    // directory, which is what a traversal would break.
    //
    // 日本語
    // 確認すべき性質は「文字列にドットが無いこと」ではない。サニタイズ後の名前は `.._.._etc_passwd` で、
    // 区切り文字が消えればドットは無害だ。確認すべきは「解決後（resolve 後）のパスがまだ一時ディレクトリの中にあること」
    // であり、トラバーサルが成功していればこれが崩れる。
    // 【補足】relative(内側, 対象) が `..` で始まる、または絶対パスになるなら、対象は内側ディレクトリの外にある。
    const inside = resolve('.qwen', 'tmp');
    const rel = relative(inside, resolve(path));
    expect(rel.startsWith('..')).toBe(false);
    expect(isAbsolute(rel)).toBe(false);

    const written = writeSkillArgs('../../etc/passwd', 'x')!;
    expect(existsSync(written)).toBe(true);
    // (Resolving two levels up from the
    // fixture would reach the real filesystem root, so assert on the fixture's
    // own tree — the traversal, had it worked, would have created these.)
    //
    // 日本語
    // （フィクスチャから 2 階層上をたどると本物のファイルシステムのルートに達してしまうので、
    // フィクスチャ自身のツリーで確認する。トラバーサルが成功していれば、これらが作られていたはずだ。）
    expect(existsSync(join(dir, 'etc'))).toBe(false);
    expect(existsSync(join(dir, '.qwen', 'etc'))).toBe(false);
  });

  it('scopes the path to the session, and derives the same path both sides', () => {
    // The record must be tied to the run that wrote it, not to a predictable
    // per-skill name any file could sit at. The session id — which the model
    // cannot choose or see — is the key, and it is read from the environment on
    // both the write and read sides.
    //
    // 日本語
    // 記録は、それを書いた実行（セッション）に結び付いていなければならない。どんなファイルでも
    // 置けてしまう、スキル単位の予測可能な名前であってはならない。キーはセッション ID（モデルが選ぶことも見ることもできない）で、
    // 書き込み側・読み込み側の両方で環境変数から読み取られる。
    // 【補足】環境変数を書き換えるテストなので、try/finally で必ず元の値に戻し、他のテストへ影響を残さない。
    const prev = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'abc-123';
    try {
      const p1 = skillArgsPath('review');
      expect(p1).toContain('abc-123');
      expect(p1).toContain('review');
      // A different session is a different file.
      // 日本語
      // セッションが違えば別のファイルになる。
      process.env['QWEN_CODE_SESSION_ID'] = 'xyz-789';
      expect(skillArgsPath('review')).not.toBe(p1);
    } finally {
      if (prev === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
      else process.env['QWEN_CODE_SESSION_ID'] = prev;
    }
  });

  it('refuses to write through a symlink planted at its path', () => {
    // A reproduction overwrote an arbitrary user-writable victim this way.
    // O_NOFOLLOW turns the planted link into an error, not a write through it.
    //
    // 日本語
    // 再現実験では、この方法でユーザーが書き込める任意のファイル（被害ファイル）が上書きされた。
    // O_NOFOLLOW により、仕掛けられたリンクは書き込み先ではなくエラーになる。
    // 【補足】O_NOFOLLOW は「パスの最後がシンボリックリンクならオープンに失敗する」OS のファイルオープンフラグ。
    const target = join(dir, 'victim.txt');
    writeFileSync(target, 'precious');
    const linkPath = skillArgsPath('review');
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(target, linkPath);

    expect(writeSkillArgs('review', 'attacker')).toBeNull();
    expect(readFileSync(target, 'utf8')).toBe('precious'); // untouched （手つかずのまま）
  });

  it('refuses a dangling symlink planted at its path', () => {
    // On POSIX this is caught by O_NOFOLLOW (ELOOP) even without the lstat
    // pre-check — deleting that block leaves the test green here. The pre-check
    // is the best-effort guard for Windows, where O_NOFOLLOW does not exist; CI
    // runs on POSIX, so this case does not isolate that guard on its own.
    //
    // 日本語
    // POSIX では lstat による事前チェックが無くても O_NOFOLLOW（ELOOP エラー）で捕まえられる。
    // そのブロックを削除してもここではテストは緑のままだ。事前チェックは O_NOFOLLOW が存在しない
    // Windows 向けのベストエフォートな防御で、CI は POSIX で動くため、このケースだけではその防御を単独で検証できない。
    // 【補足】ダングリング（dangling）シンボリックリンク = リンク先が存在しないリンク。書き込むとリンク先に新規ファイルが作られてしまう。
    const linkPath = skillArgsPath('review');
    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(join(dir, 'missing.txt'), linkPath);

    expect(writeSkillArgs('review', 'attacker')).toBeNull();
  });

  // 【補足】引数にトークンなどの秘密が含まれうるので、所有者だけが読み書きできる 0600 で作られることを確認。
  // Windows には POSIX のパーミッションが無いため skipIf で除外している。
  it.skipIf(process.platform === 'win32')(
    'writes the file mode 0600 — arguments can carry a secret',
    () => {
      writeSkillArgs('review', 'TOKEN=sk-secret');
      const mode = statSync(skillArgsPath('review')).mode & 0o777;
      expect(mode).toBe(0o600);
    },
  );

  it('writes a large argument string completely (no short write)', () => {
    // `writeSync` may write fewer bytes than asked and return the count; a
    // truncated record would lose `--comment` or mis-target the review. A big
    // value forces more than one syscall's worth.
    //
    // 日本語
    // `writeSync` は要求より少ないバイト数しか書かず、その数を返すことがある。途中で切れた記録では
    // `--comment` が失われたり、レビュー対象を取り違えたりする。大きな値を使えば 1 回のシステムコールでは書き切れなくなる。
    // 【補足】つまり実装が「全部書けるまでループする」ことを確認するテスト。
    const big = 'x'.repeat(500_000) + ' --comment';
    writeSkillArgs('review', big);
    expect(readFileSync(skillArgsPath('review'), 'utf8')).toBe(big);
  });

  it('refuses to write through a symlinked session directory', () => {
    // O_NOFOLLOW guards the file, not the parent. `s-<session> -> victim/` would
    // otherwise truncate victim/qwen-skill-args-review.txt at mode 0644.
    //
    // 日本語
    // O_NOFOLLOW が守るのはファイルであって親ディレクトリではない。そうでなければ `s-<session> -> victim/`
    // というリンクにより、victim/qwen-skill-args-review.txt がモード 0644 のまま切り詰め（truncate）られてしまう。
    // 【補足】ここではセッション用ディレクトリ自体をシンボリックリンクにした攻撃を再現し、書き込みが拒否されることを確認する。
    const prev = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'attacker';
    try {
      const victim = join(dir, 'victim');
      mkdirSync(victim, { recursive: true });
      writeFileSync(join(victim, 'qwen-skill-args-review.txt'), 'precious');
      mkdirSync(join(dir, '.qwen', 'tmp'), { recursive: true });
      symlinkSync(victim, join(dir, '.qwen', 'tmp', 's-attacker'));

      expect(writeSkillArgs('review', '6771 --comment')).toBeNull();
      expect(
        readFileSync(join(victim, 'qwen-skill-args-review.txt'), 'utf8'),
      ).toBe('precious');
    } finally {
      if (prev === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
      else process.env['QWEN_CODE_SESSION_ID'] = prev;
    }
  });

  it('reports failure when the record could not be removed', () => {
    // A revocation that silently fails leaves posting authority on disk. The
    // caller must learn it did not happen.
    //
    // 日本語
    // 取り消しが黙って失敗すると、投稿権限（--comment など）がディスク上に残ってしまう。呼び出し元は、それが行われなかったことを知る必要がある。
    writeSkillArgs('review', '6771 --comment');
    // A directory where the file should be makes rmSync-of-a-file a no-op and
    // existsSync still true — the record survives.
    //
    // 日本語
    // ファイルがあるべき場所にディレクトリがあると、ファイル向けの rmSync は何もせず、existsSync は true のまま。つまり記録が残る。
    rmSync(skillArgsPath('review'), { force: true });
    mkdirSync(skillArgsPath('review'), { recursive: true });
    expect(clearSkillArgs('review')).toBe(false);
  });

  it('clears a prior record on a bare invocation', () => {
    // `/review 6771 --comment` then a bare `/review` in the same session: the
    // second must not inherit the first's posting authority.
    //
    // 日本語
    // 同じセッションで `/review 6771 --comment` の後に引数なしの `/review` を実行した場合、
    // 2 回目が 1 回目の投稿権限を引き継いではならない。
    writeSkillArgs('review', '6771 --comment');
    expect(existsSync(skillArgsPath('review'))).toBe(true);
    expect(clearSkillArgs('review')).toBe(true);
    expect(existsSync(skillArgsPath('review'))).toBe(false);
  });

  it('puts the session scope in the directory, keeping the filename stable', () => {
    // The filename the skill prompt and cleanup reference must not move with the
    // session; the directory carries the scope.
    //
    // 日本語
    // スキルのプロンプトや後片付けが参照するファイル名はセッションによって変わってはならない。スコープはディレクトリ側が担う。
    const prev = process.env['QWEN_CODE_SESSION_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'sess-A';
    try {
      const p = skillArgsPath('review');
      expect(p).toContain('s-sess-A');
      expect(p.endsWith('qwen-skill-args-review.txt')).toBe(true);
    } finally {
      if (prev === undefined) delete process.env['QWEN_CODE_SESSION_ID'];
      else process.env['QWEN_CODE_SESSION_ID'] = prev;
    }
  });

  // 【補足】スキル名ごとに別ファイルになり、互いに上書きしないことを確認。
  it('gives each skill its own file', () => {
    writeSkillArgs('review', '6771');
    writeSkillArgs('verify', 'other');
    expect(readFileSync(skillArgsPath('review'), 'utf8')).toBe('6771');
    expect(readFileSync(skillArgsPath('verify'), 'utf8')).toBe('other');
  });

  it('returns null instead of throwing when the write fails', () => {
    // A read-only checkout must not stop a skill from running: it degrades to
    // the model reading the arguments out of the conversation, which is worse
    // but not broken. The target path is a *directory* here, so the write
    // fails with EISDIR.
    //
    // 日本語
    // 読み取り専用のチェックアウトでも、スキルの実行が止まってはならない。その場合はモデルが会話から引数を
    // 読み取る方式に縮退する。品質は落ちるが壊れはしない。ここでは対象パスを「ディレクトリ」にしているので、
    // 書き込みは EISDIR で失敗する。
    mkdirSync(skillArgsPath('review'), { recursive: true });

    expect(writeSkillArgs('review', '6771')).toBeNull();
  });
});
