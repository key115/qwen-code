/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  branchExists,
  checkoutRef,
  createBranch,
  deleteBranch,
  getHeadCommit,
  isDirtyTree,
} from './git-branch-ops.js';

// 【補足】このファイルの役割: ./git-branch-ops.ts（セッションのブランチ操作 API＝
// packages/cli/src/serve/routes/session.ts が使う git コマンドの薄いラッパー群）の単体テスト。
// 検証の観点:
//   - 各関数の基本動作（存在確認・汚れ判定・HEAD 取得・作成・切替・削除）
//   - セキュリティ: リポジトリ自身の設定（core.fsmonitor）や同梱フック（post-index-change）で
//     任意プログラムが実行されないこと（悪意あるリポジトリを開いただけで攻撃されるのを防ぐ）
//   - 障害時の扱い: unborn HEAD と環境障害の区別、診断プローブのタイムアウト上限
// 多くのセキュリティテストは「ガード無しの同じ git コマンドでは攻撃が成立する（対照実験 control）」ことも
// 確認したうえで、本体関数ではカナリア（canary＝実行されたら作られる目印ファイル）が作られないことを見る。

// 【補足】core のデバッグロガーをモックにして、warn が呼ばれたか（障害ログが残ったか）を検証する。
const warnMock = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => ({ warn: warnMock, debug: vi.fn() }),
}));

// `git-branch-ops.ts` captures `promisify(execFile)` at module load, which
// `vi.mock('node:child_process')` cannot intercept, so these tests exercise the
// real git binary against a throwaway repository. This verifies the actual
// command strings and argument ordering (e.g. the `refs/heads/` prefix,
// `--untracked-files=no`, and `-D`) rather than a mocked stand-in.
//
// 日本語
// `git-branch-ops.ts` はモジュール読み込み時に `promisify(execFile)` を取り込んでしまうため、
// `vi.mock('node:child_process')` では差し替えられない。そこでこれらのテストは、使い捨てのリポジトリに対して
// 本物の git バイナリを実行する。これにより、モックの代役ではなく実際のコマンド文字列と引数の順序
// （例: `refs/heads/` 接頭辞、`--untracked-files=no`、`-D`）を検証できる。
// 【補足】この git() はテスト側の準備・確認用ヘルパー。システム/グローバルの git 設定を読まないよう
// 環境変数で無効化し、開発者マシンの設定にテスト結果が左右されないようにしている。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
}

let repo: string;

beforeEach(() => {
  // Scrub ambient git config so the production-spawned git (which inherits
  // process.env) never resolves a system/global `core.hooksPath`.
  // 周囲（開発者環境）の git 設定を消し、本番コードが起動する git（process.env を継承する）が
  // システム/グローバルの `core.hooksPath` を解決しないようにする。
  // 【補足】その後、main ブランチで README.md を 1 コミットした最小リポジトリを毎回新規に作る。
  // commit.gpgsign=false は署名設定のある環境でもコミットが通るようにするため。
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-git-branch-ops-test-'));
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-qm', 'init');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('branchExists', () => {
  it('returns true for an existing branch', async () => {
    await expect(branchExists(repo, 'main')).resolves.toBe(true);
  });

  it('returns false for a missing branch', async () => {
    await expect(branchExists(repo, 'no-such-branch')).resolves.toBe(false);
  });

  // 【補足】`refs/heads/<name>` を明示して確認するので、同名のタグ（refs/tags/v1.0.0）はブランチとみなさない。
  it('matches only a local branch ref, not a tag of the same name', async () => {
    git(repo, 'tag', 'v1.0.0');
    await expect(branchExists(repo, 'v1.0.0')).resolves.toBe(false);
  });
});

describe('isDirtyTree', () => {
  it('returns false for a clean tree', async () => {
    await expect(isDirtyTree(repo)).resolves.toBe(false);
  });

  it('returns true when a tracked file is modified', async () => {
    fs.writeFileSync(path.join(repo, 'README.md'), 'changed\n');
    await expect(isDirtyTree(repo)).resolves.toBe(true);
  });

  // 【補足】`--untracked-files=no` により、未追跡ファイルだけなら「汚れていない」と判定する
  // （ブランチ切替を妨げるのは追跡ファイルの変更だけ、という意図【推測】）。
  it('ignores untracked files', async () => {
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');
    await expect(isDirtyTree(repo)).resolves.toBe(false);
  });

  // The plant is a `/bin/sh` script, so the attack does not exist on Windows.
  // 仕込み（plant）は `/bin/sh` スクリプトなので、この攻撃は Windows には存在しない。
  // 【補足】リポジトリのローカル設定 core.fsmonitor に「実行されるとカナリアを作るスクリプト」を指定する。
  // 悪意あるリポジトリをクローンしただけで、git status 時に任意コードが走る攻撃の再現。
  // isDirtyTree は NO_EXEC_CONFIG（`-c core.fsmonitor=` など）でこれを無効化していることを確認する。
  it.skipIf(process.platform === 'win32')(
    'does not run a helper the repository names in its own config',
    async () => {
      const canary = path.join(repo, 'PWNED');
      const helper = path.join(repo, 'plant.sh');
      // An fsmonitor helper reports "trust nothing" by failing, which keeps the
      // status correct either way — so only the canary distinguishes the two.
      // fsmonitor ヘルパーは失敗することで「何も信用するな（全部調べ直せ）」と伝えるので、どちらの場合でも
      // status の結果は正しいまま — したがって両者を見分けられるのはカナリアだけである。
      fs.writeFileSync(helper, `#!/bin/sh\ntouch '${canary}'\nexit 1\n`);
      fs.chmodSync(helper, 0o755);
      git(repo, 'config', 'core.fsmonitor', helper);
      // The refresh only re-stats what changed.
      // （インデックスの）リフレッシュは変更されたものだけを stat し直す。
      // 【補足】そのため追跡ファイルを変更して、fsmonitor が確実に問い合わせられる状態にする。
      fs.writeFileSync(path.join(repo, 'README.md'), 'changed\n');

      // Control: the fixture is a live attack when the same command is ungated.
      // 対照実験: 同じコマンドをガード無しで実行すると、この仕込みは実際に攻撃として成立する。
      git(repo, 'status', '--porcelain', '--untracked-files=no');
      expect(fs.existsSync(canary)).toBe(true);
      fs.unlinkSync(canary);

      await expect(isDirtyTree(repo)).resolves.toBe(true);
      expect(fs.existsSync(canary)).toBe(false);
    },
  );

  // `post-index-change` fires when a `status` *writes* the index — a
  // tree-shipped program no `-c core.fsmonitor=` can suppress, so only
  // `--no-optional-locks` skips the write. The control lives in its own case
  // with a fresh repo, because one ungated status consumes the stat dirt that
  // would otherwise make the guarded probe's hook fire.
  //
  // The write needs a racily-clean entry, and whether beforeEach's add and
  // commit land in one filesystem tick is luck — a loaded runner straddles
  // the tick, the status then writes nothing, and the control goes silent.
  // Re-adding with a future-dated mtime forces raciness at any tick; the
  // re-add itself writes the index and fires the hook, so reset the canary.
  //
  // 日本語
  // `post-index-change` フックは `status` がインデックスを*書き込んだ*ときに発火する — これはツリーに
  // 同梱されたプログラムで、どんな `-c core.fsmonitor=` でも抑止できない。書き込み自体を省けるのは
  // `--no-optional-locks` だけである。対照実験は新しいリポジトリを使う別のテストケースに分けている。
  // ガード無しの status を 1 回実行すると、ガード付きプローブのフックを発火させるはずの stat の汚れ
  // （stat 情報の不一致）を消費してしまうためである。
  //
  // 書き込みが起きるには「racily-clean」（mtime がインデックスの書き込み時刻と同じ刻みにあり、
  // 内容を比較しないと clean と断定できない）エントリが必要だが、beforeEach の add と commit が
  // ファイルシステムの同じ時刻刻み（tick）に収まるかは運次第である — 負荷の高いランナーでは刻みを
  // またいでしまい、status は何も書き込まず、対照実験が沈黙する。未来の日付の mtime を付けて
  // 追加し直せば、どの刻みでも racy な状態を強制できる。この再追加自体もインデックスを書き込んで
  // フックを発火させるので、カナリアをリセットする。
  // 【補足】手順: (1) .git/hooks/post-index-change にカナリアを作るフックを置く
  // (2) README.md の mtime を 1 時間後にして git add (3) カナリアを消す (4) README.md を変更して汚す。
  function plantPostIndexChangeHook(canary: string): void {
    const hook = path.join(repo, '.git', 'hooks', 'post-index-change');
    fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(hook, `#!/bin/sh\ntouch '${canary}'\n`);
    fs.chmodSync(hook, 0o755);
    const readme = path.join(repo, 'README.md');
    const future = new Date(Date.now() + 3_600_000);
    fs.utimesSync(readme, future, future);
    git(repo, 'add', 'README.md');
    fs.rmSync(canary, { force: true });
    fs.writeFileSync(readme, 'changed\n');
  }

  // 【補足】isDirtyTree は `--no-optional-locks` 付きなのでインデックスを書かず、フックも走らない。
  // 次のテストが対照実験（ガード無しの status ならフックが走る＝仕込みが有効であることの確認）。
  it.skipIf(process.platform === 'win32')(
    'does not run a tree-shipped post-index-change hook',
    async () => {
      const canary = path.join(repo, 'PIC');
      plantPostIndexChangeHook(canary);

      await expect(isDirtyTree(repo)).resolves.toBe(true);
      expect(fs.existsSync(canary)).toBe(false);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'an ungated status on a dirty tree runs the tree-shipped post-index-change hook (control)',
    async () => {
      const canary = path.join(repo, 'PIC');
      plantPostIndexChangeHook(canary);

      git(repo, 'status', '--porcelain', '--untracked-files=no');
      expect(fs.existsSync(canary)).toBe(true);
    },
  );
});

// 【補足】getHeadCommit は HEAD のコミット SHA を返し、取れなければ undefined。呼び出し側は undefined を
// 「まだコミットが無い（unborn HEAD）」と解釈するため、本当の unborn と環境障害（リポジトリ外・タイムアウト等）を
// 区別し、後者だけ警告ログを残すことを確認する。
describe('getHeadCommit', () => {
  it('returns the current HEAD commit sha', async () => {
    const expected = git(repo, 'rev-parse', 'HEAD').trim();
    await expect(getHeadCommit(repo)).resolves.toBe(expected);
  });

  it('returns undefined outside a git repository', async () => {
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-not-repo-'));
    try {
      await expect(getHeadCommit(notARepo)).resolves.toBeUndefined();
    } finally {
      fs.rmSync(notARepo, { recursive: true, force: true });
    }
  });

  // 【補足】`git init` 直後（コミット無し）は正常な unborn 状態なので、undefined を返しても警告は出さない。
  it('returns undefined for an unborn HEAD without logging a fault', async () => {
    const unborn = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-unborn-'));
    try {
      git(unborn, 'init', '-q', '-b', 'main');
      warnMock.mockClear();
      await expect(getHeadCommit(unborn)).resolves.toBeUndefined();
      expect(warnMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(unborn, { recursive: true, force: true });
    }
  });

  // 【補足】リポジトリ外では undefined を返しつつ、「git fault reading HEAD」の警告を残す（黙って空扱いにしない）。
  it('logs a fault when HEAD is unreadable outside a repository', async () => {
    const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-not-repo-'));
    try {
      warnMock.mockClear();
      await expect(getHeadCommit(notARepo)).resolves.toBeUndefined();
      expect(warnMock).toHaveBeenCalledWith(
        expect.stringContaining('git fault reading HEAD'),
      );
    } finally {
      fs.rmSync(notARepo, { recursive: true, force: true });
    }
  });

  it('bounds the fault probe so a hung git cannot double the budget', async () => {
    // The first rev-parse fails fast; the probe hangs. The probe must be
    // killed by its own small bound, not run to the hang's full length.
    // 最初の rev-parse は即座に失敗し、診断プローブはハングする。プローブはハングの全時間を待つのではなく、
    // プローブ専用の小さな上限で kill されなければならない。
    // 【補足】偽の git シム（PATH の先頭に置く）は、`--verify` を含む呼び出しなら 10 秒眠ってから 128 で終了、
    // それ以外は即 128 で終了する。プローブ上限（5 秒）で kill されるので全体は 9 秒未満で終わり、
    // kill された（終了コード 1 ではない）ので障害ログが残る。テスト自体のタイムアウトは 15 秒に延長している。
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-git-shim-'));
    const shim = path.join(shimDir, 'git');
    fs.writeFileSync(
      shim,
      '#!/bin/sh\ncase "$*" in\n  *--verify*) sleep 10; exit 128 ;;\n  *) exit 128 ;;\nesac\n',
    );
    fs.chmodSync(shim, 0o755);
    const prevPath = process.env['PATH'];
    process.env['PATH'] = `${shimDir}:${prevPath}`;
    try {
      warnMock.mockClear();
      const started = Date.now();
      await expect(getHeadCommit(repo)).resolves.toBeUndefined();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(9000);
      expect(warnMock).toHaveBeenCalledWith(
        expect.stringContaining('git fault reading HEAD'),
      );
    } finally {
      process.env['PATH'] = prevPath;
      fs.rmSync(shimDir, { recursive: true, force: true });
    }
  }, 15000);
});

describe('createBranch', () => {
  it('creates and checks out a new branch at the current commit', async () => {
    const before = git(repo, 'rev-parse', 'HEAD').trim();
    await createBranch(repo, 'feature');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe(
      'feature',
    );
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(before);
    await expect(branchExists(repo, 'feature')).resolves.toBe(true);
  });

  // 【補足】既存ブランチ名での作成は git checkout -b が失敗するので reject される。
  it('rejects when the branch already exists', async () => {
    await expect(createBranch(repo, 'main')).rejects.toThrow();
  });

  it('rejects but leaves the branch created and checked out when a post-checkout hook fails', async () => {
    // A failing post-checkout hook makes `git checkout -b` exit nonzero AFTER
    // git has already created the ref and moved HEAD (verified against real
    // git). The route must treat this as a partial success and roll back; this
    // test locks in the hazard shape that rollback guards against.
    // post-checkout フックが失敗すると、git が ref を作成し HEAD を移動した「後で」`git checkout -b` が
    // 非 0 で終了する（本物の git で確認済み）。ルート側はこれを部分的な成功として扱いロールバックしなければ
    // ならない。このテストは、そのロールバックが防いでいる危険な状態の形を固定する。
    // 【補足】ロールバック処理自体は packages/cli/src/serve/routes/session.ts のブランチ作成ルート側にある。
    const hooksDir = path.join(repo, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookPath = path.join(hooksDir, 'post-checkout');
    fs.writeFileSync(hookPath, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(hookPath, 0o755);

    const before = git(repo, 'rev-parse', 'HEAD').trim();
    await expect(createBranch(repo, 'feature')).rejects.toThrow();
    // The branch exists and HEAD moved despite the nonzero exit.
    // 非 0 終了にもかかわらず、ブランチは存在し HEAD も移動している。
    await expect(branchExists(repo, 'feature')).resolves.toBe(true);
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe(
      'feature',
    );
    expect(git(repo, 'rev-parse', 'HEAD').trim()).toBe(before);
  });
});

describe('checkoutRef', () => {
  it('switches to an existing branch', async () => {
    git(repo, 'branch', 'other');
    await checkoutRef(repo, 'other');
    expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('other');
  });

  it('rejects for an unknown ref', async () => {
    await expect(checkoutRef(repo, 'no-such-ref')).rejects.toThrow();
  });

  // The plant is a `/bin/sh` script, so the attack does not exist on Windows.
  // 仕込み（plant）は `/bin/sh` スクリプトなので、この攻撃は Windows には存在しない。
  // 【補足】isDirtyTree の同名テストと同じ core.fsmonitor 攻撃を、checkout 経路でも防げているかを確認する。
  it.skipIf(process.platform === 'win32')(
    'does not run a helper the repository names in its own config',
    async () => {
      const canary = path.join(repo, 'PWNED');
      const helper = path.join(repo, 'plant.sh');
      fs.writeFileSync(helper, `#!/bin/sh\ntouch '${canary}'\nexit 1\n`);
      fs.chmodSync(helper, 0o755);
      git(repo, 'config', 'core.fsmonitor', helper);
      git(repo, 'branch', 'other');

      // Control: the fixture is a live attack when the checkout is ungated.
      // 対照実験: ガード無しの checkout では、この仕込みが実際に攻撃として成立する。
      git(repo, 'checkout', '-q', 'other');
      expect(fs.existsSync(canary)).toBe(true);
      fs.unlinkSync(canary);

      // Guarded: `checkoutRef` must not run the helper.
      // ガード付き: `checkoutRef` はヘルパーを実行してはならない（かつ切替自体は成功する）。
      await checkoutRef(repo, 'main');
      expect(fs.existsSync(canary)).toBe(false);
      expect(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe(
        'main',
      );
    },
  );
});

describe('deleteBranch', () => {
  it('deletes an existing branch', async () => {
    git(repo, 'branch', 'doomed');
    await deleteBranch(repo, 'doomed');
    await expect(branchExists(repo, 'doomed')).resolves.toBe(false);
  });

  // 【補足】`git branch -D` による強制削除なので、main にマージされていないコミットを持つブランチも消せる。
  // 現在チェックアウト中のブランチは git 自体が削除を拒否するので reject（次のテスト）。
  it('force-deletes an unmerged branch', async () => {
    git(repo, 'checkout', '-qb', 'unmerged');
    fs.writeFileSync(path.join(repo, 'file.txt'), 'x\n');
    git(repo, 'add', 'file.txt');
    git(repo, 'commit', '-qm', 'unmerged commit');
    git(repo, 'checkout', '-q', 'main');
    await deleteBranch(repo, 'unmerged');
    await expect(branchExists(repo, 'unmerged')).resolves.toBe(false);
  });

  it('rejects when deleting the currently checked-out branch', async () => {
    await expect(deleteBranch(repo, 'main')).rejects.toThrow();
  });
});
