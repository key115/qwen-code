/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `vi.mock('node:child_process')` cannot intercept in this package (see
// git-branch-ops.test.ts), so detection runs the real git binary against
// throwaway repositories, the a1 body parsing is exercised through its
// exported pure functions, and the exec layer runs through the
// setA1ExecForTest seam.
//
// 日本語
// このパッケージでは `vi.mock('node:child_process')` で差し替えが効かない（git-branch-ops.test.ts 参照）。
// そのため、検出処理は使い捨てのリポジトリに対して本物の git バイナリで実行し、a1 の出力本体の解析は
// export された純関数を通して検証し、実行（exec）層は setA1ExecForTest という差し替え口（seam）経由で動かす。
//
// 【補足】このファイルの役割: ./aone-mrs.ts（Aone＝Alibaba 社内コードホスティング上の MR を、社内 CLI `a1` で
// 取得するバックエンド）の単体テスト。aone-mrs.ts は packages/cli/src/serve/routes/session-pr-backfill.ts と
// ./session-pr-refresh.ts から使われ、セッションに紐付く PR/MR の状態を補完・更新する。
// describe ごとの検証対象:
//   - mapAoneMrState: Aone の状態文字列 → サイドカー（セッションの PR 紐付け保存ファイル）の語彙
//   - resolveAoneWorkspaceRepo: git の origin から Aone リポジトリかどうかを判定
//   - parseAoneMrListPage / parseAoneMrView: a1 の JSON 出力の解析と不正値の拒否
//   - the a1 exec layer: エラー契約・ENOENT の扱い・バージョン下限・ページング・引数（argv）
//   - isAoneDetailUrlForRepo: 保存済み URL が「このリポジトリのこの MR」を指すかの同一性判定

import { execSync } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_PR_URL_MAX_LENGTH } from '@qwen-code/qwen-code-core';
import {
  A1_MAX_BUFFER,
  A1_TIMEOUT_MS,
  A1_VERSION_TIMEOUT_MS,
  AoneCliUnavailableError,
  AoneCommandError,
  isAoneDetailUrlForRepo,
  listAoneMergeRequests,
  mapAoneMrState,
  parseAoneMrListPage,
  parseAoneMrView,
  resolveAoneWorkspaceRepo,
  setA1ExecForTest,
  viewAoneMergeRequest,
} from './aone-mrs.js';

// 【補足】Aone の MR 状態（merged/closed/opened/reopened/accepted）を、サイドカーが使う 3 値
// （merged / closed / open）に写像する。大文字小文字は区別せず、未知・未指定は open 扱い。
describe('mapAoneMrState', () => {
  it('maps the probed Aone states onto the sidecar vocabulary', () => {
    expect(mapAoneMrState('merged')).toBe('merged');
    expect(mapAoneMrState('closed')).toBe('closed');
    expect(mapAoneMrState('opened')).toBe('open');
    expect(mapAoneMrState('reopened')).toBe('open');
    // Approved-but-unmerged is still open.
    // 承認済み（accepted）でも未マージならまだ open。
    expect(mapAoneMrState('accepted')).toBe('open');
    expect(mapAoneMrState(undefined)).toBe('open');
    expect(mapAoneMrState('MERGED')).toBe('merged');
  });
});

// 【補足】一時ディレクトリに `git init` した使い捨てリポジトリを毎回作り、origin リモートの URL を変えて
// 「Aone リポジトリとして検出されるか（repoPath と gitRoot が返るか）／undefined になるか」を確認する。
describe('resolveAoneWorkspaceRepo', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-aone-mrs-'));
    execSync('git init', { cwd: repo, stdio: 'pipe' });
  });

  afterEach(async () => {
    await fsp.rm(repo, { recursive: true, force: true });
  });

  // 【補足】scp 形式（git@host:group/project.git）の origin から、`.git` を除いたグループ付きパスを得る。
  it('resolves the full group path of an scp-style Aone origin', async () => {
    execSync(
      'git remote add origin git@gitlab.alibaba-inc.com:jspt/agentic_coding.git',
      { cwd: repo, stdio: 'pipe' },
    );
    const resolved = await resolveAoneWorkspaceRepo(repo);
    expect(resolved?.repoPath).toBe('jspt/agentic_coding');
    expect(resolved?.gitRoot).toBe(path.resolve(repo));
  });

  // 【補足】HTTPS 形式でサブグループが入れ子（group/sub/project）でも、途中のセグメントを落とさない。
  it('keeps nested-group segments intact', async () => {
    execSync(
      'git remote add origin https://gitlab.alibaba-inc.com/group/sub/project.git',
      { cwd: repo, stdio: 'pipe' },
    );
    const resolved = await resolveAoneWorkspaceRepo(repo);
    expect(resolved?.repoPath).toBe('group/sub/project');
  });

  it('keeps a GHE-shaped family host on the GitHub path', async () => {
    // `*.alibaba-inc.com` also names GitHub Enterprise instances; detection
    // is canonical-only so such a workspace keeps the gh path instead of
    // being displaced onto a1 (which authenticates against real Aone and
    // would either fail every read or serve an unrelated same-path repo).
    // `*.alibaba-inc.com` は GitHub Enterprise（GHE）のインスタンス名にも使われる。検出は正規の Aone ホストに
    // 限定しているので、そのようなワークスペースは a1 側へ奪われず gh（GitHub）側の経路に残る
    // （a1 は本物の Aone に対して認証するため、すべての読み取りが失敗するか、同じパスの無関係な
    // リポジトリを返してしまう）。
    execSync('git remote add origin git@ghe.alibaba-inc.com:team/project.git', {
      cwd: repo,
      stdio: 'pipe',
    });
    expect(await resolveAoneWorkspaceRepo(repo)).toBeUndefined();
  });

  // 【補足】第 2 引数の env に GIT_DIR が紛れ込んでいても（【推測】git フック内からデーモンを起動した場合などを想定）、
  // core の gitEnv() で無害化されて、検査対象のリポジトリ自身の origin が読まれることを確認する。
  it('sanitizes the origin probe env like every sibling git spawn', async () => {
    execSync(
      'git remote add origin git@gitlab.alibaba-inc.com:jspt/agentic_coding.git',
      { cwd: repo, stdio: 'pipe' },
    );
    // A second repo with a GitHub origin: an inherited GIT_DIR would
    // resolve the probe against it and detection would return undefined.
    // GitHub の origin を持つ 2 つ目の（おとりの）リポジトリ: 継承された GIT_DIR が効いてしまうと、
    // プローブがそちらに対して解決され、検出は undefined を返してしまう。
    const decoy = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-aone-dec-'));
    try {
      execSync('git init', { cwd: decoy, stdio: 'pipe' });
      execSync('git remote add origin git@github.com:o/r.git', {
        cwd: decoy,
        stdio: 'pipe',
      });
      const resolved = await resolveAoneWorkspaceRepo(repo, {
        GIT_DIR: path.join(decoy, '.git'),
      });
      expect(resolved?.repoPath).toBe('jspt/agentic_coding');
    } finally {
      await fsp.rm(decoy, { recursive: true, force: true });
    }
  });

  // 【補足】以下 3 つは「Aone ではない」ケース: GitHub の origin、origin 未設定、git 管理外のディレクトリ。
  // いずれも例外ではなく undefined を返し、呼び出し側は GitHub 経路や処理スキップに縮退する。
  it('returns undefined for GitHub origins', async () => {
    execSync('git remote add origin git@github.com:o/r.git', {
      cwd: repo,
      stdio: 'pipe',
    });
    expect(await resolveAoneWorkspaceRepo(repo)).toBeUndefined();
  });

  it('returns undefined when the origin is unreadable', async () => {
    expect(await resolveAoneWorkspaceRepo(repo)).toBeUndefined();
  });

  it('returns undefined outside a git repository', async () => {
    const bare = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-aone-bare-'));
    try {
      expect(await resolveAoneWorkspaceRepo(bare)).toBeUndefined();
    } finally {
      await fsp.rm(bare, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペースの cwd がリポジトリのサブディレクトリでも、上位へ辿って git ルートを見つける。
  it('finds the repository root from a nested workspace cwd', async () => {
    execSync(
      'git remote add origin git@gitlab.alibaba-inc.com:jspt/agentic_coding.git',
      { cwd: repo, stdio: 'pipe' },
    );
    const nested = path.join(repo, 'deep', 'workspace');
    await fsp.mkdir(nested, { recursive: true });
    const resolved = await resolveAoneWorkspaceRepo(nested);
    expect(resolved?.gitRoot).toBe(path.resolve(repo));
    expect(resolved?.repoPath).toBe('jspt/agentic_coding');
  });

  // POSIX-only like the sibling fake-binary suites: the shim is a shebang
  // script, which Windows does not run through execFile's PATH lookup.
  // 偽バイナリを使う兄弟のテスト群と同様に POSIX 専用: シム（shim＝差し替え用の偽 git）は
  // シバン（#!）付きスクリプトであり、Windows では execFile の PATH 探索経由で実行されないため。
  // 【補足】it.runIf(条件) は条件が true のときだけ実行するテスト（false ならスキップ扱い）。
  it.runIf(process.platform !== 'win32')(
    'carries the injected probe budget to the origin spawn',
    async () => {
      // The exec options are not observable through a mock here (file
      // header), so make the budget observable through its effect: a git
      // shim that answers later than the injected budget. Inlining the
      // parameter back to GIT_ORIGIN_TIMEOUT_MS lets the first call resolve
      // — the silent regression that returns the macOS-nightly flake.
      // ここでは exec のオプションをモック越しに観測できない（ファイル冒頭参照）ので、タイムアウト予算を
      // その効果で観測できるようにする: 注入した予算より遅れて応答する偽の git を使う。
      // もし引数を GIT_ORIGIN_TIMEOUT_MS に直書きし戻すと 1 回目の呼び出しが解決してしまう —
      // それが macOS の夜間ビルドの不安定（flake）を再発させる、気付きにくい退行である。
      // 【補足】偽 git は 1 秒後に origin URL を出力する。予算 100ms ならタイムアウトして undefined、
      // 予算 15 秒なら検出に成功する。PATH の先頭に binDir を置いて本物の git より先に見つかるようにする。
      const binDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'qwen-aone-bin-'),
      );
      try {
        const shim = path.join(binDir, 'git');
        await fsp.writeFile(
          shim,
          '#!/usr/bin/env node\nsetTimeout(() => process.stdout.write("git@gitlab.alibaba-inc.com:jspt/agentic_coding.git\\n"), 1000);\n',
        );
        await fsp.chmod(shim, 0o755);
        const env = {
          PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        };
        expect(await resolveAoneWorkspaceRepo(repo, env, 100)).toBeUndefined();
        expect(await resolveAoneWorkspaceRepo(repo, env, 15_000)).toEqual({
          gitRoot: path.resolve(repo),
          repoPath: 'jspt/agentic_coding',
        });
      } finally {
        await fsp.rm(binDir, { recursive: true, force: true });
      }
    },
  );
});

// 【補足】`a1 repo mr list --format json` の 1 ページ分（配列）を、{ number, headRefName, state } の
// 軽量な形に変換する純関数のテスト。
describe('parseAoneMrListPage', () => {
  // 【補足】a1 の一覧エントリを模したテストデータを作るヘルパー。overrides で一部を上書きする。
  function mrEntry(id: number, overrides: Record<string, unknown> = {}) {
    return {
      id,
      // Deliberately distinct from the global id: `number` must map from
      // Aone's global `id`, never the project-local `iid` (the codereview
      // URL and `mr view` both key on the global one).
      // 意図的にグローバル id とずらしている: `number` は Aone のグローバル `id` から写像すべきで、
      // プロジェクト内連番の `iid` を使ってはならない（codereview の URL も `mr view` もグローバル id をキーにする）。
      iid: id + 1000,
      state: 'opened',
      sourceBranch: `feature/${id}`,
      detailUrl: '',
      ...overrides,
    };
  }

  it('maps entries onto the slim shape', () => {
    const entries = parseAoneMrListPage([
      mrEntry(1, { state: 'merged' }),
      mrEntry(2, { state: 'reopened' }),
      mrEntry(3, { state: 'accepted' }),
    ]);
    expect(entries).toEqual([
      { number: 1, headRefName: 'feature/1', state: 'merged' },
      { number: 2, headRefName: 'feature/2', state: 'open' },
      { number: 3, headRefName: 'feature/3', state: 'open' },
    ]);
  });

  // 【補足】id が数値でない・0・小数・要素が null のものは読み飛ばし、sourceBranch が文字列でなければ
  // headRefName は空文字、未知の state は open にする（1 件の不正でページ全体を捨てない）。
  it('skips malformed entries', () => {
    const entries = parseAoneMrListPage([
      mrEntry(1),
      { id: 'not-a-number', state: 'merged' },
      { id: 0, state: 'merged' },
      { id: 1.5, state: 'merged' },
      null,
      mrEntry(2, { sourceBranch: 42, state: 'unknown-state' }),
    ]);
    expect(entries).toEqual([
      { number: 1, headRefName: 'feature/1', state: 'open' },
      { number: 2, headRefName: '', state: 'open' },
    ]);
  });

  // 【補足】一方、本体が配列でない（想定外の出力形式）ならページ全体が信用できないので AoneCommandError。
  it('refuses a non-array body', () => {
    expect(() => parseAoneMrListPage({ unexpected: true })).toThrow(
      AoneCommandError,
    );
  });
});

// 【補足】`a1 repo mr view <id> --format json` の出力（{ mergeRequest: {...} }）から、
// { number, url（detailUrl）, state } を取り出す純関数のテスト。URL はサイドカーに永続化されるため厳しく検証する。
describe('parseAoneMrView', () => {
  const DETAIL_URL =
    'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/26430560';

  it('extracts the detailUrl and mapped state', () => {
    const view = parseAoneMrView(
      {
        mergeRequest: {
          state: 'merged',
          detailUrl: DETAIL_URL,
          sourceBranch: 'yongxun',
        },
      },
      26430560,
    );
    expect(view).toEqual({
      number: 26430560,
      url: DETAIL_URL,
      state: 'merged',
    });
  });

  // 【補足】空の detailUrl や `javascript:` スキームは拒否する（【推測】UI でリンクとして描画されたときの XSS を防ぐ意図）。
  it('refuses a view without a usable detailUrl', () => {
    expect(() =>
      parseAoneMrView({ mergeRequest: { state: 'opened', detailUrl: '' } }, 1),
    ).toThrow(AoneCommandError);
    expect(() =>
      parseAoneMrView(
        { mergeRequest: { state: 'opened', detailUrl: 'javascript:alert(1)' } },
        1,
      ),
    ).toThrow(AoneCommandError);
  });

  it('refuses a detailUrl that would void the whole sidecar', () => {
    // isValidSessionPr rejects the ENTIRE list when one URL exceeds the cap
    // or carries a control character, so persisting either from an a1
    // answer would lose the session ALL of its bindings. The view must
    // degrade to "unresolved this run" instead.
    // isValidSessionPr は、1 つでも URL が上限長を超えるか制御文字を含むと、リスト「全体」を拒否する。
    // そのため a1 の応答からそのどちらかを永続化すると、セッションはすべてのバインディングを失う。
    // view は代わりに「今回の実行では未解決」へ縮退しなければならない。
    // 【補足】2 つ目の例は CRLF（\r\n）を含む URL で、ヘッダーインジェクション的な偽装行の混入を想定している。
    const oversized = `https://code.alibaba-inc.com/g/p/codereview/1${'x'.repeat(SESSION_PR_URL_MAX_LENGTH)}`;
    expect(() =>
      parseAoneMrView(
        { mergeRequest: { state: 'opened', detailUrl: oversized } },
        1,
      ),
    ).toThrow(AoneCommandError);
    expect(() =>
      parseAoneMrView(
        {
          mergeRequest: {
            state: 'opened',
            detailUrl:
              'https://code.alibaba-inc.com/g/p/codereview/1\r\nforged: 1',
          },
        },
        1,
      ),
    ).toThrow(AoneCommandError);
  });

  // 【補足】mergeRequest キーが無い・本体が null といった想定外の形も AoneCommandError で拒否する。
  it('refuses a body without mergeRequest', () => {
    expect(() => parseAoneMrView({}, 1)).toThrow(AoneCommandError);
    expect(() => parseAoneMrView(null, 1)).toThrow(AoneCommandError);
  });
});

describe('the a1 exec layer', () => {
  // The seam substitutes the a1 SPAWN (not the parsers), pinning the error
  // contract — parsed shape over exit code, ENOENT mapping, version floor —
  // without vi.mock('node:child_process').
  // 差し替え口が置き換えるのは a1 の起動（SPAWN）であってパーサーではない。これにより
  // vi.mock('node:child_process') を使わずに、エラー契約（終了コードより解析結果の形を優先する、
  // ENOENT の写像、バージョン下限）を固定（pin）する。
  // 【補足】setA1ExecForTest() を引数なしで呼ぶと本物の exec に戻り、「バージョン確認済み」フラグも
  // リセットされる。テスト間で状態が漏れないよう afterEach で毎回戻す。
  afterEach(() => {
    setA1ExecForTest();
  });

  // 【補足】下限を十分に満たすバージョン出力。各テストの偽 exec は `--version` 引数ならこれを返す。
  const HEALTHY_VERSION = { stdout: 'a1 version 9.9.9' };

  // 【補足】a1 は終了コード 0 でも、stdout に schemaVersion 'a1.error/v1' のエラーオブジェクトを返すことがある。
  // その場合も成功扱いせず、message を持つ AoneCommandError にする。
  it('treats an exit-0 a1.error/v1 body as a command error', async () => {
    setA1ExecForTest(async (args) =>
      args.includes('--version')
        ? HEALTHY_VERSION
        : {
            stdout: JSON.stringify({
              schemaVersion: 'a1.error/v1',
              message: 'repo not found',
            }),
          },
    );

    const attempt = viewAoneMergeRequest('g/p', 1);
    await expect(attempt).rejects.toBeInstanceOf(AoneCommandError);
    await expect(attempt).rejects.toThrow('repo not found');
  });

  // 【補足】終了コード 1 で exec が reject した場合でも、エラーに付いた stdout の構造化エラーを読み、
  // 汎用の「exited with code 1」ではなく具体的な原因メッセージを伝える。
  it('reads the structured cause off an exit-1 stdout', async () => {
    setA1ExecForTest(async (args) => {
      if (args.includes('--version')) return HEALTHY_VERSION;
      throw Object.assign(new Error('a1 exited with code 1'), {
        stdout: JSON.stringify({
          schemaVersion: 'a1.error/v1',
          message: 'structured cause',
        }),
      });
    });

    await expect(
      listAoneMergeRequests('g/p', { state: 'opened', pages: 1 }),
    ).rejects.toThrow('structured cause');
  });

  // 【補足】未ログイン時にログインページの HTML が返るなど、JSON でない出力はコマンドエラーとして扱う。
  it('refuses non-JSON stdout as a command error', async () => {
    setA1ExecForTest(async (args) =>
      args.includes('--version')
        ? HEALTHY_VERSION
        : { stdout: 'login page html, not json' },
    );

    await expect(viewAoneMergeRequest('g/p', 1)).rejects.toThrow(
      'a1 returned non-JSON output',
    );
  });

  // 【補足】a1 が未インストール（spawn が ENOENT）なら、バージョン確認の段階で AoneCliUnavailableError。
  // 次のテストは、バージョン確認は通ったが実際の読み取り時に ENOENT になった場合も同じ扱いになることを確認する。
  it('maps a missing a1 binary onto the unavailable error', async () => {
    setA1ExecForTest(async () => {
      throw Object.assign(new Error('spawn a1 ENOENT'), { code: 'ENOENT' });
    });

    await expect(
      listAoneMergeRequests('g/p', { state: 'opened', pages: 1 }),
    ).rejects.toThrow(AoneCliUnavailableError);
  });

  it('maps ENOENT on the read itself onto the unavailable error', async () => {
    setA1ExecForTest(async (args) => {
      if (args.includes('--version')) return HEALTHY_VERSION;
      throw Object.assign(new Error('spawn a1 ENOENT'), { code: 'ENOENT' });
    });

    await expect(viewAoneMergeRequest('g/p', 7)).rejects.toThrow(
      AoneCliUnavailableError,
    );
  });

  // 【補足】a1 のバージョンが下限（A1_MIN_VERSION）未満なら、mr list を一度も実行せずに
  // AoneCliUnavailableError で止まる（exec の呼び出しが `--version` の 1 回だけであることで確認）。
  it('rejects a below-floor a1 before any mr read', async () => {
    const calls: string[][] = [];
    setA1ExecForTest(async (args) => {
      calls.push([...args]);
      return args.includes('--version')
        ? { stdout: 'a1 version 0.1.0 (2026-01-01)' }
        : { stdout: JSON.stringify([]) };
    });

    await expect(
      listAoneMergeRequests('g/p', { state: 'opened', pages: 1 }),
    ).rejects.toThrow(AoneCliUnavailableError);
    expect(calls).toEqual([['--version']]);
  });

  it('keeps re-probing a below-floor a1 on every read', async () => {
    // The below-floor flag must not memoize: each read re-probes so the
    // actionable floor error keeps firing (and an upgrade takes effect
    // without a daemon restart). Swapping `assertA1Version` below the
    // `a1AvailabilityVerified = true` assignment would make the second read
    // skip the probe and resolve [] — this must stay red for that mutant.
    // 下限未満という判定結果はメモ化してはならない: 読み取りのたびに再プローブし、対処方法を示す
    // 下限エラーを出し続ける（そしてアップグレードがデーモン再起動なしで反映される）。
    // もし `assertA1Version` を `a1AvailabilityVerified = true` の代入より後ろへ移すと、2 回目の読み取りは
    // プローブを飛ばして [] で解決してしまう — そのような変異（mutant）に対してこのテストは失敗し続けねばならない。
    let probes = 0;
    setA1ExecForTest(async (args) => {
      if (args.includes('--version')) {
        probes += 1;
        return { stdout: 'a1 version 0.1.0' };
      }
      return { stdout: JSON.stringify([]) };
    });

    await expect(
      listAoneMergeRequests('g/p', { state: 'opened', pages: 1 }),
    ).rejects.toThrow(AoneCliUnavailableError);
    await expect(
      listAoneMergeRequests('g/p', { state: 'opened', pages: 1 }),
    ).rejects.toThrow(AoneCliUnavailableError);
    expect(probes).toBe(2);
  });

  it('applies the version floor on the view path too', async () => {
    // The refresh sweep's first a1 call of a daemon's lifetime is a VIEW
    // (no list call at all), so the floor must guard view as well — else a
    // downgraded a1 fails obscurely with no "upgrade" remedy named.
    // 更新スイープ（session-pr-refresh）がデーモンの生存期間で最初に行う a1 呼び出しは VIEW である
    // （list はまったく呼ばれない）。よって下限チェックは view も守らねばならない — さもないと、
    // ダウングレードされた a1 が「アップグレードせよ」という対処法を示さないまま分かりにくく失敗する。
    const calls: string[][] = [];
    setA1ExecForTest(async (args) => {
      calls.push([...args]);
      return args.includes('--version')
        ? { stdout: 'a1 version 0.1.0' }
        : {
            stdout: JSON.stringify({
              mergeRequest: {
                state: 'merged',
                detailUrl: 'https://code.alibaba-inc.com/g/p/codereview/7',
              },
            }),
          };
    });

    await expect(viewAoneMergeRequest('g/p', 7)).rejects.toThrow(
      AoneCliUnavailableError,
    );
    expect(calls).toEqual([['--version']]);
  });

  // 【補足】バージョン確認自体が失敗（タイムアウト等）した場合はフェイルオープン（読み取りは続行）だが、
  // 「確認済み」とは記録しない。次回は再プローブし、今度は下限未満が判明してエラーになる。
  it('re-probes the version after a failed probe instead of memoizing it', async () => {
    let probes = 0;
    setA1ExecForTest(async (args) => {
      if (args.includes('--version')) {
        probes += 1;
        if (probes === 1) {
          throw Object.assign(new Error('a1 --version timed out'), {
            killed: true,
          });
        }
        return { stdout: 'a1 version 0.1.0' };
      }
      return { stdout: JSON.stringify([]) };
    });

    // First read: the probe fails and the read fails open.
    // 1 回目の読み取り: プローブは失敗し、読み取りはフェイルオープン（エラーにせず続行）する。
    await expect(
      listAoneMergeRequests('g/p', { state: 'opened', pages: 1 }),
    ).resolves.toEqual([]);
    // Second read: the re-probe succeeds and the below-floor version rules.
    // 2 回目の読み取り: 再プローブが成功し、下限未満のバージョンであることが判定に効く。
    await expect(
      listAoneMergeRequests('g/p', { state: 'opened', pages: 1 }),
    ).rejects.toThrow(AoneCliUnavailableError);
    expect(probes).toBe(2);
  });

  // 【補足】pages: 3 を指定しても、1 ページ目の件数がサーバー固定のページサイズ（20）未満なら
  // それが最終ページなので、以降のページは取りに行かない（無駄な a1 起動を避ける）。
  it('stops paging at a short page', async () => {
    const listCalls: string[][] = [];
    setA1ExecForTest(async (args) => {
      if (args.includes('--version')) return HEALTHY_VERSION;
      listCalls.push([...args]);
      return {
        stdout: JSON.stringify([
          { id: 1, state: 'opened', sourceBranch: 'b-1' },
          { id: 2, state: 'opened', sourceBranch: 'b-2' },
        ]),
      };
    });

    const entries = await listAoneMergeRequests('g/p', {
      state: 'opened',
      pages: 3,
    });

    expect(entries).toEqual([
      { number: 1, headRefName: 'b-1', state: 'open' },
      { number: 2, headRefName: 'b-2', state: 'open' },
    ]);
    // 2 entries < the server-fixed page size of 20: no further page.
    // 2 件 < サーバー固定のページサイズ 20 なので、次のページは無い。
    expect(listCalls).toHaveLength(1);
  });

  // 【補足】a1 に渡す引数列（argv）を完全一致で固定する。a1 側の CLI 仕様と食い違うと実運用で
  // 失敗するため、引数の順序・綴りの変更を検知する目的。次のテストは view 側の argv と解析結果を確認する。
  it('pins the list argv for a merged-state page', async () => {
    const listCalls: string[][] = [];
    setA1ExecForTest(async (args) => {
      if (args.includes('--version')) return HEALTHY_VERSION;
      listCalls.push([...args]);
      return { stdout: JSON.stringify([]) };
    });

    await listAoneMergeRequests('jspt/agentic_coding', {
      state: 'merged',
      pages: 1,
    });

    expect(listCalls).toEqual([
      [
        'repo',
        'mr',
        'list',
        '--repo',
        'jspt/agentic_coding',
        '--state',
        'merged',
        '--page',
        '1',
        '--format',
        'json',
      ],
    ]);
  });

  it('parses a successful view end-to-end through the seam', async () => {
    const viewCalls: string[][] = [];
    setA1ExecForTest(async (args) => {
      if (args.includes('--version')) return HEALTHY_VERSION;
      viewCalls.push([...args]);
      return {
        stdout: JSON.stringify({
          mergeRequest: {
            state: 'merged',
            detailUrl:
              'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/77',
          },
        }),
      };
    });

    const view = await viewAoneMergeRequest('jspt/agentic_coding', 77);

    expect(view).toEqual({
      number: 77,
      url: 'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/77',
      state: 'merged',
    });
    expect(viewCalls).toEqual([
      [
        'repo',
        'mr',
        'view',
        '77',
        '--repo',
        'jspt/agentic_coding',
        '--format',
        'json',
      ],
    ]);
  });

  // 【補足】すべての a1 起動にタイムアウト（と出力サイズ上限 maxBuffer）が付くこと。
  // デーモンのイベントループ上で外部コマンドが無期限にぶら下がる・巨大出力でメモリを食うのを防ぐ。
  // `--version` は短いタイムアウトのみ、list は A1_TIMEOUT_MS と A1_MAX_BUFFER。
  it('passes the bounded exec options to every a1 spawn', async () => {
    const seen: Array<{ args: readonly string[]; options: unknown }> = [];
    setA1ExecForTest(async (args, options) => {
      seen.push({ args, options });
      return args.includes('--version')
        ? HEALTHY_VERSION
        : { stdout: JSON.stringify([]) };
    });

    await listAoneMergeRequests('g/p', { state: 'opened', pages: 1 });

    const version = seen.find((c) => c.args.includes('--version'));
    const list = seen.find((c) => c.args.includes('list'));
    expect(version?.options).toEqual({ timeout: A1_VERSION_TIMEOUT_MS });
    expect(list?.options).toEqual({
      timeout: A1_TIMEOUT_MS,
      maxBuffer: A1_MAX_BUFFER,
    });
  });
});

// 【補足】保存済みの URL が、指定リポジトリ（repoPath）の指定 MR 番号の detailUrl
// （https://code.alibaba-inc.com/<repo>/codereview/<id>）と同一とみなせるかを判定する関数のテスト。
// session-pr-refresh のスイープで「どの番号を a1 で view するか」を選ぶのに使われる。
describe('isAoneDetailUrlForRepo', () => {
  const repoPath = 'jspt/agentic_coding';
  const WEB =
    'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/26430560';

  it('matches only the detailUrl shape a1 actually produces', () => {
    expect(isAoneDetailUrlForRepo(repoPath, 26430560, WEB)).toBe(true);
    // Case, trailing slash, and query noise normalize away.
    // ホスト名の大文字小文字、末尾スラッシュ、クエリといったノイズは正規化で取り除かれる。
    expect(
      isAoneDetailUrlForRepo(
        repoPath,
        26430560,
        'https://CODE.ALIBABA-INC.COM/jspt/agentic_coding/codereview/26430560/?x=1',
      ),
    ).toBe(true);
    // `:443` is the https default — WHATWG origin drops it.
    // `:443` は https の既定ポートなので、WHATWG の URL 仕様ではオリジンから省かれる（同一扱い）。
    expect(
      isAoneDetailUrlForRepo(
        repoPath,
        26430560,
        'https://code.alibaba-inc.com:443/jspt/agentic_coding/codereview/26430560',
      ),
    ).toBe(true);
  });

  it('refuses spellings the sidecar write path would also reject', () => {
    // Identity must agree with updateSessionPrStates' exact canonical
    // equality, else the sweep would view a number whose state can never
    // land (burning a capped slot). Git host, http scheme, and an explicit
    // port all canonicalize differently from a1's web-host https detailUrl.
    // 同一性の判定は updateSessionPrStates の「正規化後の完全一致」と一致していなければならない。
    // さもないとスイープが、状態を決して反映できない番号を view してしまう（上限付きの枠を浪費する）。
    // git 用ホスト（gitlab.*）、http スキーム、明示的な非既定ポートは、いずれも a1 が返す
    // Web ホストの https detailUrl とは異なる形に正規化される。
    expect(
      isAoneDetailUrlForRepo(
        repoPath,
        26430560,
        'https://gitlab.alibaba-inc.com/jspt/agentic_coding/codereview/26430560',
      ),
    ).toBe(false);
    expect(
      isAoneDetailUrlForRepo(
        repoPath,
        26430560,
        'http://code.alibaba-inc.com/jspt/agentic_coding/codereview/26430560',
      ),
    ).toBe(false);
    expect(
      isAoneDetailUrlForRepo(
        repoPath,
        26430560,
        'https://code.alibaba-inc.com:8443/jspt/agentic_coding/codereview/26430560',
      ),
    ).toBe(false);
  });

  // 【補足】別リポジトリ、別の MR 番号、GitHub の URL はもちろん不一致。
  it('refuses other repos, other numbers, and other platforms', () => {
    expect(
      isAoneDetailUrlForRepo(
        repoPath,
        26430560,
        'https://code.alibaba-inc.com/other/repo/codereview/26430560',
      ),
    ).toBe(false);
    expect(
      isAoneDetailUrlForRepo(
        repoPath,
        26430560,
        'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/99',
      ),
    ).toBe(false);
    expect(
      isAoneDetailUrlForRepo(
        repoPath,
        26430560,
        'https://github.com/elsewhere/other/pull/26430560',
      ),
    ).toBe(false);
    // The legacy fabricated shape is NOT the detailUrl shape.
    // 旧来の（自前で組み立てていた）`.../pull/<id>` 形式は detailUrl の形ではない。
    expect(
      isAoneDetailUrlForRepo(
        repoPath,
        26430560,
        'https://gitlab.alibaba-inc.com/jspt/agentic_coding/pull/26430560',
      ),
    ).toBe(false);
  });
});
