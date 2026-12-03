/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: gitWorktreeService.ts が提供する「worktree セッションマーカー」と
// 「準備済み worktree の掃除（removePreparedUserWorktree）」を実ファイル・実 git で検証する。
// - セッションマーカー: worktree 直下の `.qwen-session` ファイル。中身はその worktree を所有する
//   セッション ID。tools/exit-worktree.ts は readWorktreeSessionMarkerOutcome() で所有者を読み、
//   別セッションの worktree を誤って削除しないよう守る（null/missing は「マーカー無し＝削除可」と解釈される）。
// - 準備済み worktree: 作成したが一度もセッションにアタッチされていない worktree。
//   cli/src/serve/branch-worktree-preparation.ts と cli/src/serve/routes/session.ts から掃除に使われる。
// ここでのテストの多くは「ユーザーのデータを消さない」「所有者判定を不在と取り違えない」という
// 安全側の約束（fail-closed）を確かめている。
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorktreeSessionMarker,
  GitWorktreeService,
  readWorktreeSessionMarker,
  readWorktreeSessionMarkerOutcome,
  replaceWorktreeSessionMarker,
  writeWorktreeSessionMarker,
  worktreeBranchForSlug,
} from './gitWorktreeService.js';

// 【補足】各テストは一時ディレクトリに空の git リポジトリ（コミット無し）を作り、終了後に削除する。
let repo: string;

beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-worktree-marker-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Qwen Test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'qwen@example.invalid'], {
    cwd: repo,
  });
});

afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

// 【補足】マーカーの読み書きの厳格さ（シンボリックリンク/ハードリンク拒否、上書き防止、競合時の扱い）を検証する。
describe('strict worktree session markers', () => {
  // 【補足】空や空白だけの不正なマーカー（通常ファイル）は、writeWorktreeSessionMarker で修復（上書き）できる。
  it.each(['', ' \n'])('repairs an invalid regular marker', async (content) => {
    await fs.writeFile(path.join(repo, '.qwen-session'), content, 'utf8');

    await writeWorktreeSessionMarker(repo, 'session-b');

    await expect(readWorktreeSessionMarker(repo)).resolves.toBe('session-b');
  });

  // 【補足】ヘルパー実行ファイルを指定する危険な環境変数（GIT_ASKPASS や GIT_SSH_COMMAND など）が
  // 設定されていても、実際の simple-git 呼び出しが gitEnv() で除去して正常に動くことを確認する。
  // 除去しないと、存在しないヘルパーが起動されて失敗するか、最悪の場合任意コマンド実行につながる。
  // process.env を直接書き換えるので finally で必ず元に戻す。
  it.each([
    'GIT_ASKPASS',
    'SSH_ASKPASS',
    'GIT_SSH',
    'GIT_SSH_COMMAND',
    'GIT_EXEC_PATH',
    'GIT_TEMPLATE_DIR',
    'GIT_EXTERNAL_DIFF',
    'GIT_PROXY_COMMAND',
    'PREFIX',
  ])('sanitizes %s before a real simple-git call', async (key) => {
    const previous = process.env[key];
    process.env[key] = '/definitely/not/a/git-helper';
    try {
      await expect(
        new GitWorktreeService(repo).getRepoTopLevel(),
      ).resolves.toBe(await fs.realpath(repo));
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  // 【補足】createWorktreeSessionMarker は排他的作成（既にあれば EEXIST で失敗）で、既存の所有者を上書きしない。
  it('creates once and refuses to overwrite an existing owner', async () => {
    await createWorktreeSessionMarker(repo, 'session-a');

    expect(await readWorktreeSessionMarker(repo)).toBe('session-a');
    await expect(
      createWorktreeSessionMarker(repo, 'session-b'),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readWorktreeSessionMarker(repo)).toBe('session-a');
  });

  // 【補足】replaceWorktreeSessionMarker は「期待する所有者」が一致するときだけ置き換える
  // （比較して交換する compare-and-swap 的な動作）。不一致なら 'owner changed' で拒否する。
  it('replaces only the expected regular-file owner', async () => {
    await createWorktreeSessionMarker(repo, 'session-a');

    await expect(
      replaceWorktreeSessionMarker(repo, 'session-other', 'session-b'),
    ).rejects.toThrow('owner changed');
    expect(await readWorktreeSessionMarker(repo)).toBe('session-a');

    await replaceWorktreeSessionMarker(repo, 'session-a', 'session-b');
    expect(await readWorktreeSessionMarker(repo)).toBe('session-b');
  });

  // 【補足】マーカーがシンボリックリンクだと、書き込みでリンク先（worktree 外かもしれない任意ファイル）を
  // 書き換えてしまう恐れがある。作成・置換・書き込みはすべて拒否、読み取りは null、リンク先は無傷であることを確認。
  it.skipIf(process.platform === 'win32')(
    'refuses a symlink marker',
    async () => {
      const target = path.join(repo, 'target');
      await fs.writeFile(target, 'session-a', 'utf8');
      await fs.symlink(target, path.join(repo, '.qwen-session'));

      await expect(
        createWorktreeSessionMarker(repo, 'session-b'),
      ).rejects.toBeDefined();
      await expect(
        replaceWorktreeSessionMarker(repo, 'session-a', 'session-b'),
      ).rejects.toBeDefined();
      await expect(
        writeWorktreeSessionMarker(repo, 'session-b'),
      ).rejects.toBeDefined();
      await expect(readWorktreeSessionMarker(repo)).resolves.toBeNull();
      expect(await fs.readFile(target, 'utf8')).toBe('session-a');
    },
  );

  // 【補足】ハードリンクされたマーカー（nlink > 1）への書き込みは、別名で共有されている inode を
  // 書き換えることになるので拒否する。一方で読み取りは許可する（理由は下のコメント参照）。
  it('refuses a hard-linked marker', async () => {
    const target = path.join(repo, 'target');
    await fs.writeFile(target, 'session-a', 'utf8');
    await fs.link(target, path.join(repo, '.qwen-session'));

    await expect(
      replaceWorktreeSessionMarker(repo, 'session-a', 'session-b'),
    ).rejects.toBeDefined();
    await expect(
      writeWorktreeSessionMarker(repo, 'session-b'),
    ).rejects.toBeDefined();
    // Deliberate: lenient reads resolve the owner even at nlink > 1.
    // Reading through a hard link is harmless — writing through one is what
    // the strict-guarded write paths above refuse — and the publisher's own
    // link-then-unlink leaves complete content at nlink 2, which a null here
    // would misreport as "no marker" to exit_worktree's removal guard.
    // 日本語
    // 意図的な挙動: 寛容な読み取り（lenient read）は nlink > 1 でも所有者を返す。
    // ハードリンク越しの読み取りは無害で、危険なのはハードリンク越しの書き込み（上の厳格ガード付き書き込みが拒否するもの）。
    // しかも公開処理自身の「link してから unlink」は、完全な内容を nlink 2 の状態で残しうる。
    // ここで null を返すと、exit_worktree の削除ガードに「マーカー無し」と誤報してしまう。
    await expect(readWorktreeSessionMarker(repo)).resolves.toBe('session-a');
    expect(await fs.readFile(target, 'utf8')).toBe('session-a');
  });

  it('reads a marker caught in the link-then-unlink publish window', async () => {
    // createWorktreeSessionMarkerExclusive publishes by linking the staged
    // sibling onto the marker path and only then unlinking the sibling, so
    // a crash between the two (or a concurrent reader) leaves the marker at
    // nlink 2 holding complete, fsync'd content. exit_worktree reads a null
    // owner as "no marker — allow removal", so the lenient read must still
    // resolve the owner while writes stay refused.
    // 日本語
    // createWorktreeSessionMarkerExclusive は、一時ファイル（staged sibling）をマーカーのパスへ link し、
    // その後で一時ファイルを unlink する方式で公開する。そのため両者の間でクラッシュする（または並行して
    // 読まれる）と、マーカーは nlink 2 のまま、完全で fsync 済みの内容を保持する。exit_worktree は所有者が
    // null だと「マーカー無し — 削除を許可」と読むので、寛容な読み取りは所有者を返し続け、書き込みは拒否し続けなければならない。
    const markerPath = path.join(repo, '.qwen-session');
    const stagedPath = `${markerPath}.deadbeef.tmp`;
    await fs.writeFile(stagedPath, 'session-a', 'utf8');
    await fs.link(stagedPath, markerPath);

    await expect(readWorktreeSessionMarker(repo)).resolves.toBe('session-a');
    await expect(
      writeWorktreeSessionMarker(repo, 'session-b'),
    ).rejects.toBeDefined();
    await expect(readWorktreeSessionMarker(repo)).resolves.toBe('session-a');
  });

  it('reports inconclusive — never absence — when the marker identity changes mid-read', async () => {
    // A concurrent ownership transfer publishes through atomicWriteFile
    // (sibling temp + rename), so the marker path gets a new inode while
    // the reader holds it open. Collapsing that into null would read as
    // "no marker — allow removal" to exit_worktree's ownership guard.
    // 日本語
    // 並行する所有権移転は atomicWriteFile（隣に一時ファイルを書いて rename）で公開されるため、
    // 読み取り側がファイルを開いている間にマーカーのパスが新しい inode に変わることがある。
    // これを null にまとめてしまうと、exit_worktree の所有者ガードには「マーカー無し — 削除を許可」と読まれる。
    // 【補足】ここでは FileHandle のプロトタイプの stat() をスパイし、読み取り前後で inode 番号（ino）が
    // 変わったように見せかけて競合を再現している。prototype を取るために一度ファイルを開いて閉じている。
    // 期待値: 結果を区別する版（Outcome）は 'inconclusive'（判定不能）、まとめる版は null。
    // スパイを戻した後は通常どおり 'owned' になる。
    await createWorktreeSessionMarker(repo, 'session-a');
    const markerPath = path.join(repo, '.qwen-session');

    const probe = await fs.open(markerPath, 'r');
    const prototype = Object.getPrototypeOf(probe) as typeof probe;
    await probe.close();
    const originalStat = prototype.stat;
    const statSpy = vi
      .spyOn(prototype, 'stat')
      .mockImplementation(async function (this: typeof probe) {
        const stats = await originalStat.call(this);
        return Object.assign(stats, { ino: stats.ino === 1 ? 2 : 1 });
      });
    try {
      await expect(readWorktreeSessionMarkerOutcome(repo)).resolves.toEqual({
        state: 'inconclusive',
      });
      // The collapsing variant keeps its contract for badge-style callers.
      // 日本語
      // まとめる版（null を返す方）は、バッジ表示のような呼び出し側向けに従来の約束を保つ。
      await expect(readWorktreeSessionMarker(repo)).resolves.toBeNull();
    } finally {
      statSpy.mockRestore();
    }

    await expect(readWorktreeSessionMarkerOutcome(repo)).resolves.toEqual({
      state: 'owned',
      sessionId: 'session-a',
    });
  });

  // 【補足】Outcome 版は「マーカーが無い（missing）」と「所有されている（owned）」を区別して返す。
  // state フィールドで種類を判別するユニオン型（判別可能ユニオン, discriminated union）になっている。
  it('distinguishes a missing marker from an owned one', async () => {
    await expect(readWorktreeSessionMarkerOutcome(repo)).resolves.toEqual({
      state: 'missing',
    });
    await createWorktreeSessionMarker(repo, 'session-a');
    await expect(readWorktreeSessionMarkerOutcome(repo)).resolves.toEqual({
      state: 'owned',
      sessionId: 'session-a',
    });
  });

  it('reads an oversized marker as present, never as absent', async () => {
    // Writers cap owner ids at 512 bytes, so bounded content beyond that cap
    // can never equal a real owner — returning it keeps exit_worktree's
    // "owner !== current session" refusal engaged instead of collapsing the
    // marker into "no marker — allow removal". 513 = 512-byte cap + 1.
    // 日本語
    // 書き込み側は所有者 ID を 512 バイトに制限しているので、上限を超える（読み取り上限内の）内容は
    // 本物の所有者と一致し得ない。それをそのまま返せば、exit_worktree の「所有者 !== 現在のセッション」による
    // 拒否が働き続け、「マーカー無し — 削除を許可」に化けない。513 = 512 バイトの上限 + 1。
    await fs.writeFile(path.join(repo, '.qwen-session'), 'x'.repeat(600));

    await expect(readWorktreeSessionMarker(repo)).resolves.toBe(
      'x'.repeat(513),
    );
  });

  // 【補足】GIT_DIR / GIT_WORK_TREE がおとり（decoy）リポジトリを指していても、マーカー作成時の
  // 除外ルール（.git/info/exclude への `/.qwen-session` 追記）が本来のリポジトリに書かれ、
  // おとり側には書かれないことを確認する。継承した GIT_DIR に従うと別リポジトリを書き換えてしまう。
  it('writes the exclude rule to the owning repo despite inherited git env', async () => {
    const decoy = await fs.mkdtemp(path.join(os.tmpdir(), 'git-env-decoy-'));
    execFileSync('git', ['init', '-q'], { cwd: decoy });
    const previousGitDir = process.env['GIT_DIR'];
    const previousGitWorkTree = process.env['GIT_WORK_TREE'];
    const previousGitAskpass = process.env['GIT_ASKPASS'];
    process.env['GIT_DIR'] = path.join(decoy, '.git');
    process.env['GIT_WORK_TREE'] = decoy;
    process.env['GIT_ASKPASS'] = '/definitely/not/an/askpass';
    try {
      await createWorktreeSessionMarker(repo, 'session-a');
    } finally {
      if (previousGitDir === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = previousGitDir;
      if (previousGitWorkTree === undefined) {
        delete process.env['GIT_WORK_TREE'];
      } else {
        process.env['GIT_WORK_TREE'] = previousGitWorkTree;
      }
      if (previousGitAskpass === undefined) {
        delete process.env['GIT_ASKPASS'];
      } else {
        process.env['GIT_ASKPASS'] = previousGitAskpass;
      }
    }

    await expect(
      fs.readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf8'),
    ).resolves.toContain('/.qwen-session');
    await expect(
      fs.readFile(path.join(decoy, '.git', 'info', 'exclude'), 'utf8'),
    ).resolves.not.toContain('/.qwen-session');
    await fs.rm(decoy, { recursive: true, force: true });
  });
});

// 【補足】removePreparedUserWorktree()（準備済み worktree の強制削除）の安全条件を検証する。
// 削除してよいのは、マーカー所有者が期待どおりで、HEAD が基点コミットから動いておらず、
// 未保存の変更（無視ファイル・隠し変更・サブモジュール内のファイル含む）が無い場合だけ。
// どれか 1 つでも崩れれば、ユーザーやエージェントの作業を守るため削除を拒否する。
describe('prepared worktree cleanup', () => {
  // 【補足】空コミットを作ってそれを基点に worktree を作成し、既定ではマーカー（所有者 session-a）を置くヘルパー。
  // marker=false にするとマーカー無し（所有者 null）の準備済み worktree になる。
  async function createPreparedWorktree(slug: string, marker = true) {
    execFileSync('git', ['commit', '--allow-empty', '-qm', 'base'], {
      cwd: repo,
    });
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    const service = new GitWorktreeService(repo);
    const created = await service.createUserWorktree(slug, baseCommit);
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    if (marker) {
      await createWorktreeSessionMarker(created.worktree.path, 'session-a');
    }
    return { baseCommit, service, worktreePath: created.worktree.path };
  }

  // 【補足】削除成功時、worktree の削除後・ブランチ削除前にチェックポイント用コールバック（onWorktreeRemoved）が
  // 1 回呼ばれることを確認する。呼び出し側はここでジャーナル（復旧用の記録）を更新する【推測】。
  it('checkpoints worktree removal before deleting the branch', async () => {
    const { baseCommit, service, worktreePath } =
      await createPreparedWorktree('cleanup');
    const removedCheckpoint = vi.fn().mockResolvedValue(undefined);

    await expect(
      service.removePreparedUserWorktree(
        'cleanup',
        'session-a',
        baseCommit,
        removedCheckpoint,
      ),
    ).resolves.toEqual({ success: true });
    expect(removedCheckpoint).toHaveBeenCalledOnce();
    await expect(fs.stat(worktreePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      service.getPreparedUserWorktreeBranchTip('cleanup'),
    ).resolves.toBeNull();
  });

  // 【補足】マーカー作成途中で残った一時ファイル（`.qwen-session.<hex>.tmp`）は「変更」とみなさず削除してよい。
  it('removes a prepared worktree with an orphaned marker temp file', async () => {
    const { baseCommit, service, worktreePath } =
      await createPreparedWorktree('marker-temp');
    await fs.writeFile(
      path.join(worktreePath, '.qwen-session.deadbeef.tmp'),
      'staged',
      'utf8',
    );

    await expect(
      service.removePreparedUserWorktree(
        'marker-temp',
        'session-a',
        baseCommit,
      ),
    ).resolves.toEqual({ success: true });
  });

  it('removes a prepared worktree whose marker sits at nlink 2 in the publish window', async () => {
    // Publish residue: createWorktreeSessionMarkerExclusive links the
    // staged sibling onto the marker path and only then unlinks the
    // sibling, so a crash in between leaves `.qwen-session` at nlink 2
    // with complete, fsync'd content naming the owner. The owner gate is a
    // read-only comparison — removal unlinks names and never writes
    // through the inode — so the residue must still match its owner;
    // refusing it leaks the worktree, its branch, and the recovery journal
    // forever.
    // 日本語
    // 公開処理の残骸: createWorktreeSessionMarkerExclusive は一時ファイルをマーカーのパスへ link してから
    // 一時ファイルを unlink するので、その間でクラッシュすると `.qwen-session` が nlink 2 のまま、所有者名を
    // 含む完全で fsync 済みの内容で残る。所有者ゲートは読み取り専用の比較で、削除は名前を unlink するだけで
    // inode 越しに書き込むことはない。よってこの残骸も所有者と一致しなければならない。拒否すると、
    // worktree・そのブランチ・復旧ジャーナルが永遠に漏れる（掃除されずに残り続ける）。
    const { baseCommit, service, worktreePath } = await createPreparedWorktree(
      'publish-residue',
      false,
    );
    const markerPath = path.join(worktreePath, '.qwen-session');
    const stagedPath = `${markerPath}.deadbeef.tmp`;
    await fs.writeFile(stagedPath, 'session-a', 'utf8');
    await fs.link(stagedPath, markerPath);

    await expect(
      service.removePreparedUserWorktree(
        'publish-residue',
        'session-a',
        baseCommit,
      ),
    ).resolves.toEqual({ success: true });
    await expect(fs.stat(worktreePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      service.getPreparedUserWorktreeBranchTip('publish-residue'),
    ).resolves.toBeNull();
  });

  // 【補足】GIT_DIR がおとりのクローンを指していても、削除処理は本来のリポジトリの worktree を対象にすることを確認する。
  it('removes the owning worktree despite an inherited GIT_DIR', async () => {
    const { baseCommit, service, worktreePath } =
      await createPreparedWorktree('isolated-env');
    const decoyParent = await fs.mkdtemp(
      path.join(os.tmpdir(), 'git-env-decoy-'),
    );
    const decoy = path.join(decoyParent, 'repo');
    execFileSync('git', ['clone', '-q', repo, decoy]);
    execFileSync('git', ['config', 'user.name', 'Qwen Test'], { cwd: decoy });
    execFileSync('git', ['config', 'user.email', 'qwen@example.invalid'], {
      cwd: decoy,
    });
    execFileSync('git', ['commit', '--allow-empty', '-qm', 'decoy'], {
      cwd: decoy,
    });
    const previousGitDir = process.env['GIT_DIR'];
    const previousGitWorkTree = process.env['GIT_WORK_TREE'];
    process.env['GIT_DIR'] = path.join(decoy, '.git');
    delete process.env['GIT_WORK_TREE'];

    try {
      await expect(
        service.removePreparedUserWorktree(
          'isolated-env',
          'session-a',
          baseCommit,
        ),
      ).resolves.toEqual({ success: true });
      await expect(fs.stat(worktreePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      if (previousGitDir === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = previousGitDir;
      if (previousGitWorkTree === undefined) {
        delete process.env['GIT_WORK_TREE'];
      } else {
        process.env['GIT_WORK_TREE'] = previousGitWorkTree;
      }
      await fs.rm(decoyParent, { recursive: true, force: true });
    }
  });

  // 【補足】--skip-worktree / --assume-unchanged で git status から隠された変更も「変更あり」と判定し、
  // 削除を拒否してユーザーの変更を残すことを確認する。git status だけを見ると見逃すケース。
  it.each(['--skip-worktree', '--assume-unchanged'])(
    'preserves modified files hidden by %s',
    async (hiddenFlag) => {
      await fs.writeFile(path.join(repo, 'tracked.txt'), 'base', 'utf8');
      execFileSync('git', ['add', 'tracked.txt'], { cwd: repo });
      const { baseCommit, service, worktreePath } =
        await createPreparedWorktree('hidden-index');
      const trackedPath = path.join(worktreePath, 'tracked.txt');
      await fs.writeFile(trackedPath, 'user change', 'utf8');
      execFileSync('git', ['update-index', hiddenFlag, 'tracked.txt'], {
        cwd: worktreePath,
      });

      await expect(
        service.removePreparedUserWorktree(
          'hidden-index',
          'session-a',
          baseCommit,
        ),
      ).resolves.toEqual({
        success: false,
        error: 'Worktree contains changes',
      });
      await expect(fs.readFile(trackedPath, 'utf8')).resolves.toBe(
        'user change',
      );
    },
  );

  // 【補足】worktree 削除後（コールバック内）に別プロセスがブランチの先端を動かした場合、
  // ブランチは削除せず保持（branchPreserved: true）することを確認する。commit-tree + update-ref で
  // worktree を使わずに新しいコミットを作り、競合を再現している。
  it('preserves a branch whose tip moves after worktree removal', async () => {
    const { baseCommit, service } = await createPreparedWorktree('moved');
    const tree = execFileSync('git', ['rev-parse', `${baseCommit}^{tree}`], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    let movedTip = '';

    const result = await service.removePreparedUserWorktree(
      'moved',
      'session-a',
      baseCommit,
      async () => {
        movedTip = execFileSync(
          'git',
          ['commit-tree', tree, '-p', baseCommit, '-m', 'moved'],
          { cwd: repo, encoding: 'utf8' },
        ).trim();
        execFileSync(
          'git',
          [
            'update-ref',
            `refs/heads/${worktreeBranchForSlug('moved')}`,
            movedTip,
          ],
          { cwd: repo },
        );
      },
    );

    expect(result).toEqual({ success: true, branchPreserved: true });
    await expect(
      service.getPreparedUserWorktreeBranchTip('moved'),
    ).resolves.toBe(movedTip);
  });

  // 【補足】所有者 null（マーカー無しのはず）で呼んだのにマーカーがある＝誰かが取得した可能性があるので拒否する。
  it('refuses cleanup when an unexpected marker appears', async () => {
    const { baseCommit, service, worktreePath } =
      await createPreparedWorktree('claimed');

    await expect(
      service.removePreparedUserWorktree('claimed', null, baseCommit),
    ).resolves.toEqual({
      success: false,
      error: 'Worktree marker owner changed',
    });
    await expect(fs.stat(worktreePath)).resolves.toBeDefined();
  });

  // 【補足】マーカー作成前（所有者 null）の未変更 worktree は削除できる。
  it('removes an unchanged prepared worktree before marker creation', async () => {
    const { baseCommit, service, worktreePath } = await createPreparedWorktree(
      'unclaimed',
      false,
    );

    await expect(
      service.removePreparedUserWorktree('unclaimed', null, baseCommit),
    ).resolves.toEqual({ success: true });
    await expect(fs.stat(worktreePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】追跡されているが初期化されていないサブモジュール（gitlink, モード 160000）のディレクトリに
  // ユーザーがファイルを置いた場合、git status では見えにくいがデータなので削除を拒否する。
  it('preserves files inside an uninitialized tracked submodule', async () => {
    execFileSync('git', ['commit', '--allow-empty', '-qm', 'base'], {
      cwd: repo,
    });
    const gitlinkCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    execFileSync(
      'git',
      [
        'update-index',
        '--add',
        '--cacheinfo',
        `160000,${gitlinkCommit},vendor/module`,
      ],
      { cwd: repo },
    );
    execFileSync('git', ['commit', '-qm', 'track submodule'], { cwd: repo });
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim();
    const service = new GitWorktreeService(repo);
    const created = await service.createUserWorktree(
      'submodule-data',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    await createWorktreeSessionMarker(created.worktree.path, 'session-a');
    const submodulePath = path.join(created.worktree.path, 'vendor', 'module');
    await fs.mkdir(submodulePath, { recursive: true });
    await fs.writeFile(path.join(submodulePath, 'user.txt'), 'keep me', 'utf8');

    await expect(
      service.removePreparedUserWorktree(
        'submodule-data',
        'session-a',
        baseCommit,
      ),
    ).resolves.toMatchObject({ success: false });
    await expect(
      fs.readFile(path.join(submodulePath, 'user.txt'), 'utf8'),
    ).resolves.toBe('keep me');
  });

  // 【補足】`.qwen-session` 自体がリポジトリで追跡されている場合、マーカーとして信用できないので拒否する。
  it('refuses cleanup when the ownership marker is tracked', async () => {
    await fs.writeFile(path.join(repo, '.qwen-session'), 'session-a', 'utf8');
    execFileSync('git', ['add', '.qwen-session'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'tracked marker'], { cwd: repo });
    const { baseCommit, service, worktreePath } = await createPreparedWorktree(
      'tracked-marker',
      false,
    );

    await expect(
      service.removePreparedUserWorktree(
        'tracked-marker',
        'session-a',
        baseCommit,
      ),
    ).resolves.toEqual({
      success: false,
      error: 'Worktree marker is tracked',
    });
    await expect(fs.stat(worktreePath)).resolves.toBeDefined();
  });

  // 【補足】worktree 内で detached HEAD に切り替えてコミットしても、HEAD が基点から動いたので削除を拒否し、
  // そのコミットを残す（'Worktree checkout changed'）。
  it('preserves a clean detached commit in the prepared worktree', async () => {
    const { baseCommit, service, worktreePath } =
      await createPreparedWorktree('detached-commit');
    execFileSync('git', ['checkout', '--detach', '-q'], { cwd: worktreePath });
    execFileSync('git', ['commit', '--allow-empty', '-qm', 'detached work'], {
      cwd: worktreePath,
    });
    const detachedCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: worktreePath,
      encoding: 'utf8',
    }).trim();

    await expect(
      service.removePreparedUserWorktree(
        'detached-commit',
        'session-a',
        baseCommit,
      ),
    ).resolves.toEqual({
      success: false,
      error: 'Worktree checkout changed',
    });
    await expect(fs.stat(worktreePath)).resolves.toBeDefined();
    expect(
      execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: worktreePath,
        encoding: 'utf8',
      }).trim(),
    ).toBe(detachedCommit);
  });

  // 【補足】マーカーと同名でもサブディレクトリ内のファイルはマーカーではなくユーザーのデータとして扱う。
  it('refuses cleanup for a nested file named like the ownership marker', async () => {
    const { baseCommit, service, worktreePath } =
      await createPreparedWorktree('nested-marker');
    const nestedMarker = path.join(worktreePath, 'nested', '.qwen-session');
    await fs.mkdir(path.dirname(nestedMarker), { recursive: true });
    await fs.writeFile(nestedMarker, 'user-data', 'utf8');

    await expect(
      service.removePreparedUserWorktree(
        'nested-marker',
        'session-a',
        baseCommit,
      ),
    ).resolves.toEqual({
      success: false,
      error: 'Worktree contains changes',
    });
    await expect(fs.readFile(nestedMarker, 'utf8')).resolves.toBe('user-data');
  });

  // 【補足】最初の清浄性チェックの後に無視対象ファイル（*.log）が作られる競合（TOCTOU）を再現する。
  // getPreparedUserWorktreeBranchTip をスパイし、その呼び出しの途中でファイルを作ることで
  // 「チェックとチェックの間に状態が変わる」タイミングを作っている。2 回目のチェックで検出して拒否するはず。
  it('refuses an ignored file created after the first clean check', async () => {
    const { baseCommit, service, worktreePath } =
      await createPreparedWorktree('late-ignored');
    const ignored = path.join(worktreePath, 'late.log');
    await fs.appendFile(path.join(repo, '.git', 'info', 'exclude'), '*.log\n');
    const readTip = service.getPreparedUserWorktreeBranchTip.bind(service);
    vi.spyOn(service, 'getPreparedUserWorktreeBranchTip').mockImplementation(
      async (slug) => {
        const tip = await readTip(slug);
        await fs.writeFile(ignored, 'user-data', 'utf8');
        return tip;
      },
    );

    await expect(
      service.removePreparedUserWorktree(
        'late-ignored',
        'session-a',
        baseCommit,
      ),
    ).resolves.toEqual({
      success: false,
      error: 'Worktree contains changes',
    });
    await expect(fs.readFile(ignored, 'utf8')).resolves.toBe('user-data');
  });

  // 【補足】同様に、最初の所有者確認の後でマーカーの所有者が session-b に書き換わる競合を再現し、拒否することを確認する。
  it('refuses a marker owner changed after the first identity check', async () => {
    const { baseCommit, service, worktreePath } =
      await createPreparedWorktree('late-owner');
    const readTip = service.getPreparedUserWorktreeBranchTip.bind(service);
    vi.spyOn(service, 'getPreparedUserWorktreeBranchTip').mockImplementation(
      async (slug) => {
        const tip = await readTip(slug);
        await fs.writeFile(
          path.join(worktreePath, '.qwen-session'),
          'session-b',
          'utf8',
        );
        return tip;
      },
    );

    await expect(
      service.removePreparedUserWorktree('late-owner', 'session-a', baseCommit),
    ).resolves.toEqual({
      success: false,
      error: 'Worktree marker owner changed',
    });
    await expect(readWorktreeSessionMarker(worktreePath)).resolves.toBe(
      'session-b',
    );
  });
});
