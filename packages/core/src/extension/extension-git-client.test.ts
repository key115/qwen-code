/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { simpleGit } from 'simple-git';
import type { SimpleGit, SimpleGitFactory, SimpleGitOptions } from 'simple-git';
import { createExtensionGitClient } from './extension-git-client.js';

// 【補足】このファイルの役割: 拡張機能を Git から取得する際の simple-git クライアントを安全な設定で生成する
// packages/core/src/extension/extension-git-client.ts の createExtensionGitClient() の単体テスト。
// 本番では packages/core/src/extension/github.ts から呼ばれる。主な検証観点:
//   1. 認証付き操作は安全な HTTPS URL に限る（引数注入・URL 内ユーザー情報・改行などを拒否）
//   2. simple-git v4 の安全ガード（unsafe 設定キーの誤検知）を、製品が生成したキーの分だけ解除する
//   3. 子プロセス git の環境変数を許可リスト方式で制限し、周囲の秘密（GITHUB_TOKEN 等）や
//      ユーザーの git 設定を持ち込まない。端末プロンプトも禁止する（#13447 のハング対策）
// 前半のテストは実際に `git --version` を起動し、後半は偽の SimpleGit で渡された環境変数を観察する。

// 【補足】実際の simple-git を使うファクトリ。CI（.github/workflows/qwen-triage.yml 等）では PATH 上の git が
// プロキシ用ラッパースクリプトに置き換えられているため、QWEN_CI_REAL_GIT があれば本物の git バイナリを使う。
const realSimpleGit = ((
  baseDir: string,
  options?: Partial<SimpleGitOptions>,
) => {
  const binary = process.env['QWEN_CI_REAL_GIT'];
  return simpleGit(baseDir, binary ? { ...options, binary } : options);
}) as SimpleGitFactory;

describe('createExtensionGitClient', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'extension-git-client-'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】接続先 IP の固定（http.curloptResolve）や protocol.allow などのネットワーク設定と認証を
  // 組み合わせても、simple-git の安全ガードに弾かれず git プロセスが実際に起動する（outputHandler が呼ばれる）ことを確認する。
  it('runs authenticated Git commands with pinned network config', async () => {
    let spawned = false;
    const git = createExtensionGitClient(realSimpleGit, {
      baseDir: tempDir,
      networkPolicy: 'public',
      networkConfig: [
        'http.curloptResolve=git.example.com:443:8.8.8.8',
        'http.followRedirects=false',
        'http.proxy=',
        'protocol.allow=never',
        'protocol.https.allow=always',
      ],
      authentication: {
        source: 'https://git.example.com/owner/repo.git',
        credential: { username: 'user', password: 'token' },
      },
    });
    git.outputHandler(() => {
      spawned = true;
    });

    await expect(git.version()).resolves.toBeDefined();
    expect(spawned).toBe(true);
  });

  // 【補足】ネットワーク設定なし・認証ありの組み合わせでも git が起動できることを確認する。
  it('runs authenticated Git commands without pinned network config', async () => {
    let spawned = false;
    const git = createExtensionGitClient(realSimpleGit, {
      baseDir: tempDir,
      authentication: {
        source: 'https://git.example.com/owner/repo.git',
        credential: { username: 'user', password: 'token' },
      },
    });
    git.outputHandler(() => {
      spawned = true;
    });

    await expect(git.version()).resolves.toBeDefined();
    expect(spawned).toBe(true);
  });

  // 【補足】認証情報を付けてはいけない URL の拒否を検証する（パラメータ化テスト）。
  //   - 平文 http（認証ヘッダーが盗聴される）
  //   - '--upload-pack=...'（git のオプションとして解釈される引数注入）
  //   - バックスラッシュでホストを偽装する URL、URL 内のユーザー:パスワード、末尾の改行
  it.each([
    'http://git.example.com/owner/repo.git',
    '--upload-pack=attacker-command',
    'https://github.com\\@attacker.example/repo.git',
    'https://user:pass@git.example.com/owner/repo.git',
    'https://git.example.com/owner/repo.git\n',
  ])('rejects unsafe credentialed Git source %s', (source) => {
    expect(() =>
      createExtensionGitClient(realSimpleGit, {
        baseDir: tempDir,
        authentication: {
          source,
          credential: { username: 'user', password: 'token' },
        },
      }),
    ).toThrow(
      'Credentialed Git operations require a valid HTTPS repository URL.',
    );
  });

  // 【補足】URL に 'alias' や 'credential.helper' などの文字列が含まれていると、simple-git の
  // アンカー無しの危険キー検出が、製品が生成する `http.<URL>.extraHeader` キーを誤検知（偽陽性）する。
  // 該当カテゴリだけを解除しているので、こうした URL でも git が起動できることを確認する。
  it.each([
    ['alias', 'https://github.com/owner/alias-service.git'],
    [
      'credential helper',
      'https://git.example.com/owner/credential.helper.git',
    ],
    // argv-parser 3.0.0 added these unanchored matchers; a URL containing one
    // would fail the credentialed client pre-spawn unless the category is
    // enabled for the product-generated extraHeader key.
    //
    // 日本語
    // argv-parser 3.0.0 で以下のアンカー無しマッチャーが追加された。URL にこれらのいずれかが含まれると、
    // 製品側で生成した extraHeader キーに対してそのカテゴリを有効にしない限り、
    // 認証付きクライアントは git 起動前に失敗してしまう。
    ['include path', 'https://git.example.com/owner/include.path/repo.git'],
    ['includeif', 'https://git.example.com/owner/includeif.x/repo.git'],
    ['includeif without a dot', 'https://git.example.com/owner/includeifx'],
    [
      'submodule update',
      'https://git.example.com/owner/submodule.update/repo.git',
    ],
    ['tar command', 'https://git.example.com/owner/tar.command/repo.git'],
    ['trailer cmd', 'https://git.example.com/owner/trailer.cmd/repo.git'],
    [
      'trailer command',
      'https://git.example.com/owner/trailer.command/repo.git',
    ],
    ['difftool cmd', 'https://git.example.com/owner/difftool.cmd/repo.git'],
    ['difftool path', 'https://git.example.com/owner/difftool.path/repo.git'],
    ['filter process', 'https://git.example.com/owner/filter.process/repo.git'],
    [
      'gpg default key command',
      'https://git.example.com/owner/gpg.defaultkeycommand/repo.git',
    ],
    [
      'interactive diff filter',
      'https://git.example.com/owner/interactive.difffilter/repo.git',
    ],
    ['pager', 'https://git.example.com/owner/pagerx/repo.git'],
    [
      'uploadpack pack objects hook',
      'https://git.example.com/owner/uploadpack.packobjectshook/repo.git',
    ],
    ['url insteadof', 'https://git.example.com/owner/urlxx.insteadof/repo.git'],
  ])(
    'runs authenticated Git commands when the URL contains %s text',
    async (_label, source) => {
      let spawned = false;
      const git = createExtensionGitClient(realSimpleGit, {
        baseDir: tempDir,
        authentication: {
          source,
          credential: { username: 'user', password: 'token' },
        },
      });
      git.outputHandler(() => {
        spawned = true;
      });

      await expect(git.version()).resolves.toBeDefined();
      expect(spawned).toBe(true);
    },
  );

  // 【補足】誤検知の解除が広がりすぎていないことの検証。URL が 'alias' を含むため alias カテゴリは
  // 解除されるが、無関係な credential.helper の `-c` 指定は引き続き拒否され、git は起動しない。
  it('does not allow unrelated unsafe config for a URL false positive', async () => {
    let spawned = false;
    const git = createExtensionGitClient(realSimpleGit, {
      baseDir: tempDir,
      authentication: {
        source: 'https://github.com/owner/alias-service.git',
        credential: { username: 'user', password: 'token' },
      },
    });
    git.outputHandler(() => {
      spawned = true;
    });

    await expect(
      git.raw(['-c', 'credential.helper=store', '--version']),
    ).rejects.toThrow('allowUnsafeCredentialHelper');
    expect(spawned).toBe(false);
  });

  // 【補足】親プロセスに GIT_CONFIG_COUNT 系の環境変数（外部の Authorization ヘッダー）があっても、
  // 匿名の public 操作では制限環境に置き換わるため引き継がれず、simple-git の安全ガードにも
  // 弾かれずに git が起動することを確認する。vi.stubEnv の変更は afterEach の unstubAllEnvs で戻る。
  it('does not inherit Git config count for anonymous public commands', async () => {
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'http.extraHeader');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'Authorization: Basic external');
    let spawned = false;
    const git = createExtensionGitClient(realSimpleGit, {
      baseDir: tempDir,
      networkPolicy: 'public',
    });
    git.outputHandler(() => {
      spawned = true;
    });

    await expect(git.version()).resolves.toBeDefined();
    expect(spawned).toBe(true);
  });

  // 【補足】偽の SimpleGit（env() に渡された環境を記録するだけ）を使い、制限環境に
  // GITHUB_TOKEN・gh_token・AWS_SECRET_ACCESS_KEY などの周囲の秘密が含まれないことを確認する。
  // 認証ありの場合は対象 URL 専用の extraHeader キーが GIT_CONFIG_KEY_0 に設定される。
  // `as unknown as SimpleGit` は、必要なメソッドだけ持つ偽オブジェクトを型上 SimpleGit として扱うための変換。
  it('does not inherit ambient secrets into restricted environments', () => {
    vi.stubEnv('GITHUB_TOKEN', 'ambient-github-token');
    vi.stubEnv('gh_token', 'ambient-gh-token');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'ambient-aws-secret');
    const environments: Array<Record<string, string>> = [];
    const fakeGit = {
      env: (environment: Record<string, string>) => {
        environments.push(environment);
        return fakeGit;
      },
    } as unknown as SimpleGit;
    const factory = (() => fakeGit) as unknown as SimpleGitFactory;

    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
    });
    createExtensionGitClient(factory, {
      baseDir: tempDir,
      authentication: {
        source: 'https://git.example.com/owner/repo.git',
        credential: { username: 'user', password: 'token' },
      },
    });

    expect(environments).toHaveLength(2);
    for (const environment of environments) {
      expect(environment).not.toHaveProperty('GITHUB_TOKEN');
      expect(environment).not.toHaveProperty('gh_token');
      expect(environment).not.toHaveProperty('AWS_SECRET_ACCESS_KEY');
      expect(environment).toHaveProperty('GIT_CONFIG_NOSYSTEM', '1');
    }
    expect(environments[1]).toHaveProperty(
      'GIT_CONFIG_KEY_0',
      'http.https://git.example.com/owner/repo.git.extraHeader',
    );
  });

  // Regression for #13447: loading an extension whose Git source needs
  // authentication hung every startup. Git reads its credential prompt from
  // /dev/tty, which the Ink TUI already holds in raw mode, so the prompt can
  // be neither answered nor dismissed and nothing upstream cancels it.
  // GIT_CONFIG_GLOBAL=/dev/null also drops the user's credential helper, so
  // there is no non-interactive fallback left. Pin the same guard the rest of
  // the repo pins (review/lib/git.ts, review-worktree-lease.ts,
  // team-memory-sync.ts, ssh-workspace-script.ts) so it fails fast instead.
  //
  // 日本語
  // #13447 の回帰テスト: Git ソースに認証が必要な拡張機能を読み込むと、毎回の起動がハングしていた。
  // Git は認証プロンプトを /dev/tty から読むが、Ink の TUI が既に raw モードで握っているため、
  // プロンプトには答えることも閉じることもできず、上流でキャンセルするものも無い。
  // GIT_CONFIG_GLOBAL=/dev/null によりユーザーの認証ヘルパーも外れるので、非対話の代替手段も残らない。
  // リポジトリの他の箇所（review/lib/git.ts、review-worktree-lease.ts、team-memory-sync.ts、
  // ssh-workspace-script.ts）と同じガード（GIT_TERMINAL_PROMPT=0）を固定し、ハングせず即座に失敗させる。
  // 【補足】あわせて PATH/TMPDIR が親から引き継がれること、認証ありでは GIT_CONFIG_VALUE_0 に
  // `Authorization: Basic base64(user:token)` が入ることも検証している。
  it('disables terminal credential prompts in restricted environments', () => {
    vi.stubEnv('PATH', '/stubbed/bin');
    vi.stubEnv('TMPDIR', '/stubbed/tmp');
    const environments: Array<Record<string, string>> = [];
    const fakeGit = {
      env: (environment: Record<string, string>) => {
        environments.push(environment);
        return fakeGit;
      },
    } as unknown as SimpleGit;
    const factory = (() => fakeGit) as unknown as SimpleGitFactory;

    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
    });
    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
      authentication: {
        source: 'https://git.example.com/owner/repo.git',
        credential: { username: 'user', password: 'token' },
      },
    });

    expect(environments).toHaveLength(2);
    for (const environment of environments) {
      expect(environment).toHaveProperty('GIT_TERMINAL_PROMPT', '0');
      // The rest of the allowlist must be unchanged by adding the guard.
      // ガードを追加しても、許可リストの他の項目は変わっていないこと。
      expect(environment).toHaveProperty('GIT_CONFIG_NOSYSTEM', '1');
      expect(environment).toHaveProperty('GIT_CONFIG_GLOBAL', '/dev/null');
      expect(environment).toHaveProperty('PATH', '/stubbed/bin');
      expect(environment).toHaveProperty('TMPDIR', '/stubbed/tmp');
    }
    expect(environments[1]).toHaveProperty('GIT_CONFIG_COUNT', '1');
    expect(environments[1]).toHaveProperty(
      'GIT_CONFIG_VALUE_0',
      `Authorization: Basic ${Buffer.from('user:token', 'utf8').toString('base64')}`,
    );
  });

  it('allowlists every guarded key the restricted environment sets', () => {
    // v4 throws when the task env names a guarded key the client did not opt
    // into, so a key added to the environment without reaching the allow list
    // fails every credentialed or public install before git spawns.
    //
    // 日本語
    // simple-git v4 は、クライアントが明示許可していない保護対象キーがタスクの環境変数にあると例外を投げる。
    // そのため、環境にキーを追加したのに許可リストへ反映されていないと、認証付き/public のインストールが
    // すべて git 起動前に失敗する。
    // 【補足】ファクトリに渡された options.allowEnvironment を記録し、制限環境中のすべての GIT_* キーが
    // 含まれていることを確認する。
    const allowlists: string[][] = [];
    const environments: Array<Record<string, string>> = [];
    const fakeGit = {
      env: (environment: Record<string, string>) => {
        environments.push(environment);
        return fakeGit;
      },
    } as unknown as SimpleGit;
    const factory = ((_baseDir: string, options?: SimpleGitOptions) => {
      allowlists.push([...(options?.allowEnvironment ?? [])]);
      return fakeGit;
    }) as unknown as SimpleGitFactory;

    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
    });
    createExtensionGitClient(factory, {
      baseDir: tempDir,
      networkPolicy: 'public',
      authentication: {
        source: 'https://git.example.com/owner/repo.git',
        credential: { username: 'user', password: 'token' },
      },
    });

    expect(environments).toHaveLength(2);
    for (const [index, environment] of environments.entries()) {
      const guarded = Object.keys(environment).filter((key) =>
        key.toUpperCase().startsWith('GIT_'),
      );
      expect(guarded.length).toBeGreaterThan(0);
      expect(allowlists[index]).toEqual(expect.arrayContaining(guarded));
    }
  });
});
