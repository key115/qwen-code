// 【補足】このファイルの役割: workspace-skill-management.ts の installWorkspaceSkill について、
// 障害からの回復（recovery）と並行インストール時の安全性を検証するテスト。
// - GitHub ソース: Contents API（fetch をスタブ）が失敗/1000 件上限に達したときの
//   git clone フォールバック（child_process.execFile をモック）と、その際の秘密情報の扱い
// - ステージング/バックアップ領域（.installing- / .backup-）の後片付けが、生きている別の
//   インストール（同一プロセス内の並行処理や別デーモン）の成果物を消さないこと
// - コピー失敗・ファイル消失などのステージング障害を 500 skill_staging_failed として報告すること
// 呼び出し元は server.ts / routes/workspace-skills.ts 経由の workspace-service/index.ts installWorkspaceSkill。
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installWorkspaceSkill } from './workspace-skill-management.js';

// 【補足】git コマンド実行（execFile）だけをモックに差し替え、他の child_process 機能は本物を使う。
// importOriginal で元モジュールを読み、スプレッド構文 `...` で全エクスポートをコピーしてから上書きする。
const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: execFileMock,
}));

// 【補足】roots は作成した一時ディレクトリ（afterEach で削除）、markdown は指定名の SKILL.md 本文を作る。
const roots: string[] = [];
const markdown = (name: string) =>
  `---\nname: ${name}\ndescription: Reproduction fixture\n---\nInstructions.\n`;
async function temporary() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pr15030-probe-'));
  roots.push(root);
  return root;
}
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  execFileMock.mockReset();
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe('workspace Skill install recovery', () => {
  // 【補足】Contents API でサブディレクトリ（references）の一覧取得が 429 で失敗した場合、
  // API で途中まで取得した内容（api-only.txt）を破棄し、git clone フォールバックで取得した
  // 完全な内容（SKILL.md と references/guide.md）だけがインストールされることを検証する。
  // .qwen 直下に作業用ディレクトリが残らないことも確認する。
  // 【補足】execFile モックは 'clone' のとき fixture をクローン先（引数の最後）へコピーして代用する。
  it('installs every file after a nested Contents API request fails', async () => {
    const workspace = await temporary();
    const fixture = await temporary();
    await fs.mkdir(path.join(fixture, 'skills/foo/references'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(fixture, 'skills/foo/SKILL.md'),
      markdown('foo'),
    );
    await fs.writeFile(
      path.join(fixture, 'skills/foo/references/guide.md'),
      'guide',
    );
    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        const operation =
          args[0] === 'clone'
            ? fs.cp(fixture, args[args.length - 1], { recursive: true })
            : Promise.resolve();
        void operation.then(
          () => callback(null, '', ''),
          (error: Error) => callback(error, '', ''),
        );
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/contents/skills/foo/references?'))
          return new Response('rate limited', { status: 429 });
        if (input.includes('/contents/skills/foo?'))
          return Response.json([
            {
              name: 'api-only.txt',
              type: 'file',
              path: 'skills/foo/api-only.txt',
              download_url:
                'https://raw.githubusercontent.com/owner/repo/main/skills/foo/api-only.txt',
            },
            {
              name: 'SKILL.md',
              type: 'file',
              path: 'skills/foo/SKILL.md',
              download_url:
                'https://raw.githubusercontent.com/owner/repo/main/skills/foo/SKILL.md',
            },
            { name: 'references', type: 'dir', path: 'skills/foo/references' },
          ]);
        if (input.endsWith('/api-only.txt'))
          return new Response('discard partial attempt');
        if (input.endsWith('/SKILL.md')) return new Response(markdown('foo'));
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );
    await installWorkspaceSkill(workspace, {
      name: 'foo',
      scope: 'workspace',
      source: {
        type: 'github',
        url: 'https://github.com/owner/repo/blob/main/skills/foo/SKILL.md',
      },
    });
    expect(
      await fs.readFile(
        path.join(workspace, '.qwen/skills/foo/SKILL.md'),
        'utf8',
      ),
    ).toBe(markdown('foo'));
    expect(
      await fs.readFile(
        path.join(workspace, '.qwen/skills/foo/references/guide.md'),
        'utf8',
      ),
    ).toBe('guide');
    expect(
      (await fs.readdir(path.join(workspace, '.qwen/skills/foo'))).sort(),
    ).toEqual(['SKILL.md', 'references']);
    expect(await fs.readdir(path.join(workspace, '.qwen'))).toEqual(['skills']);
  });

  // 【補足】名前が 'foo.' で始まる別スキル（例: foo.reference-1）のインストールが GitHub 取得中で
  // 停止している間に 'foo' をインストールしても、'foo' の残骸掃除がそのステージング領域を
  // 誤って消さないことを検証する。pause/ready の Promise で victim を SKILL.md 取得時点に止めている。
  it.each(['foo.reference-1', 'foo.notes-abc123', 'bar.reference-1'])(
    'preserves all staged files while installing another skill (%s)',
    async (name) => {
      const workspace = await temporary();
      const source = await temporary();
      await fs.writeFile(path.join(source, 'SKILL.md'), markdown('foo'));
      let release!: () => void;
      let parked!: () => void;
      const pause = new Promise<void>((resolve) => {
        release = resolve;
      });
      const ready = new Promise<void>((resolve) => {
        parked = resolve;
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string) => {
          if (input.includes('/contents/skills/foo?'))
            return Response.json([
              {
                name: 'a.txt',
                type: 'file',
                path: 'skills/foo/a.txt',
                download_url:
                  'https://raw.githubusercontent.com/owner/repo/main/skills/foo/a.txt',
              },
              {
                name: 'SKILL.md',
                type: 'file',
                path: 'skills/foo/SKILL.md',
                download_url:
                  'https://raw.githubusercontent.com/owner/repo/main/skills/foo/SKILL.md',
              },
            ]);
          if (input.endsWith('/a.txt')) return new Response('must survive');
          if (input.endsWith('/SKILL.md')) {
            parked();
            await pause;
            return new Response(markdown(name));
          }
          throw new Error(`Unexpected fetch: ${input}`);
        }),
      );
      const victim = installWorkspaceSkill(workspace, {
        name,
        scope: 'workspace',
        source: {
          type: 'github',
          url: 'https://github.com/owner/repo/blob/main/skills/foo/SKILL.md',
        },
      });
      await ready;
      try {
        await installWorkspaceSkill(workspace, {
          name: 'foo',
          scope: 'workspace',
          source: { type: 'folder', path: source },
        });
      } finally {
        release();
      }
      await victim;
      expect(
        await fs.readFile(
          path.join(workspace, '.qwen/skills', name, 'a.txt'),
          'utf8',
        ),
      ).toBe('must survive');
      expect(
        await fs.readFile(
          path.join(workspace, '.qwen/skills', name, 'SKILL.md'),
          'utf8',
        ),
      ).toBe(markdown(name));
    },
  );

  // 【補足】Contents API の一覧がちょうど 1000 件（GitHub が黙って切り詰める上限）の場合、
  // 不完全な可能性があるので git clone にフォールバックすることを検証する。クローン内の
  // .git（トークン入り config）はインストールされず、qwen-skill-git- 一時ディレクトリも残らない。
  it('falls back to git when a Contents API listing reaches the page limit', async () => {
    const workspace = await temporary();
    const fixture = await temporary();
    await fs.writeFile(path.join(fixture, 'SKILL.md'), markdown('foo'));
    await fs.writeFile(path.join(fixture, 'a.txt'), 'must survive');
    const before = new Set(await fs.readdir(os.tmpdir()));
    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        const checkout = args[args.length - 1];
        const operation =
          args[0] === 'clone'
            ? fs.cp(fixture, checkout, { recursive: true }).then(async () => {
                await fs.mkdir(path.join(checkout, '.git'), {
                  recursive: true,
                });
                await fs.writeFile(
                  path.join(checkout, '.git/config'),
                  '[remote "origin"]\n\turl = https://x-access-token:ghp_SECRET@github.com/owner/repo.git\n',
                );
              })
            : Promise.resolve();
        void operation.then(
          () => callback(null, '', ''),
          (error: Error) => callback(error, '', ''),
        );
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/contents?ref=main')) {
          return Response.json(
            Array.from({ length: 1000 }, (_, index) =>
              index === 0
                ? {
                    name: 'SKILL.md',
                    type: 'file',
                    path: 'SKILL.md',
                    download_url:
                      'https://raw.githubusercontent.com/owner/repo/main/SKILL.md',
                  }
                : {
                    name: `missing-${index}.txt`,
                    type: 'file',
                    path: `missing-${index}.txt`,
                  },
            ),
          );
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );
    await installWorkspaceSkill(workspace, {
      name: 'foo',
      scope: 'workspace',
      source: {
        type: 'github',
        url: 'https://github.com/owner/repo/blob/main/SKILL.md',
      },
    });
    expect(execFileMock).toHaveBeenCalled();
    expect(
      (await fs.readdir(path.join(workspace, '.qwen/skills/foo'))).sort(),
    ).toEqual(['SKILL.md', 'a.txt']);
    expect(
      await fs.readFile(path.join(workspace, '.qwen/skills/foo/a.txt'), 'utf8'),
    ).toBe('must survive');
    expect(
      (await fs.readdir(os.tmpdir())).filter(
        (name) => name.startsWith('qwen-skill-git-') && !before.has(name),
      ),
    ).toEqual([]);
  });

  // 【補足】git フォールバック中のステージング段階で copyFile が ENOSPC（ディスク容量不足）で
  // 失敗した場合、クライアント入力の問題ではなくサーバー側の障害として 500 skill_staging_failed を
  // 返すことを検証する。
  it('reports a staging fault during the git fallback as a server error', async () => {
    const workspace = await temporary();
    const fixture = await temporary();
    await fs.writeFile(path.join(fixture, 'SKILL.md'), markdown('foo'));
    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        const operation =
          args[0] === 'clone'
            ? fs.cp(fixture, args[args.length - 1], { recursive: true })
            : Promise.resolve();
        void operation.then(
          () => callback(null, '', ''),
          (error: Error) => callback(error, '', ''),
        );
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/contents?ref=main')) {
          return new Response('rate limited', { status: 429 });
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );
    const copyFile = vi
      .spyOn(fs, 'copyFile')
      .mockImplementationOnce(async (_source, target) => {
        throw Object.assign(new Error('no space left on device'), {
          code: 'ENOSPC',
          dest: String(target),
        });
      });

    try {
      await expect(
        installWorkspaceSkill(workspace, {
          name: 'foo',
          scope: 'workspace',
          source: {
            type: 'github',
            url: 'https://github.com/owner/repo/blob/main/SKILL.md',
          },
        }),
      ).rejects.toMatchObject({
        code: 'skill_staging_failed',
        statusCode: 500,
      });
    } finally {
      copyFile.mockRestore();
    }
  });

  // 【補足】フォルダからのインストールでは、ルート直下の .git ディレクトリ（認証情報を含み得る）を
  // コピーしないことを検証する。
  it('excludes a root-level .git directory from a folder install', async () => {
    const workspace = await temporary();
    const source = await temporary();
    await fs.writeFile(path.join(source, 'SKILL.md'), markdown('foo'));
    await fs.writeFile(path.join(source, 'a.txt'), 'must survive');
    await fs.mkdir(path.join(source, '.git'));
    await fs.writeFile(
      path.join(source, '.git/config'),
      '[remote "origin"]\n\turl = https://x-access-token:ghp_SECRET@github.com/owner/repo.git\n',
    );
    await installWorkspaceSkill(workspace, {
      name: 'foo',
      scope: 'workspace',
      source: { type: 'folder', path: source },
    });
    expect(
      (await fs.readdir(path.join(workspace, '.qwen/skills/foo'))).sort(),
    ).toEqual(['SKILL.md', 'a.txt']);
  });

  // 【補足】QWEN_HOME をワークスペースの .qwen にすると、global スコープと workspace スコープの
  // スキル置き場が同じディレクトリになる。その状態で workspace の 'foo' インストール中に
  // global の 'foo' インストール（名前不一致で失敗する）が走っても、生きているステージング領域を
  // 掃除で消さず、先行インストールが a.txt を含めて完了することを検証する。
  it('keeps a live staging directory when another scope shares the base directory', async () => {
    const workspace = await temporary();
    const source = await temporary();
    await fs.writeFile(path.join(source, 'SKILL.md'), markdown('other'));
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = path.join(workspace, '.qwen');
    let release!: () => void;
    let parked!: () => void;
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      parked = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/contents/skills/foo?'))
          return Response.json([
            {
              name: 'a.txt',
              type: 'file',
              path: 'skills/foo/a.txt',
              download_url:
                'https://raw.githubusercontent.com/owner/repo/main/skills/foo/a.txt',
            },
            {
              name: 'SKILL.md',
              type: 'file',
              path: 'skills/foo/SKILL.md',
              download_url:
                'https://raw.githubusercontent.com/owner/repo/main/skills/foo/SKILL.md',
            },
          ]);
        if (input.endsWith('/a.txt')) return new Response('must survive');
        if (input.endsWith('/SKILL.md')) {
          parked();
          await pause;
          return new Response(markdown('foo'));
        }
        throw new Error(`Unexpected fetch: ${input}`);
      }),
    );
    try {
      const victim = installWorkspaceSkill(workspace, {
        name: 'foo',
        scope: 'workspace',
        source: {
          type: 'github',
          url: 'https://github.com/owner/repo/blob/main/skills/foo/SKILL.md',
        },
      });
      await ready;
      try {
        await expect(
          installWorkspaceSkill(workspace, {
            name: 'foo',
            scope: 'global',
            source: { type: 'folder', path: source },
          }),
        ).rejects.toMatchObject({ code: 'skill_name_mismatch' });
      } finally {
        release();
      }
      await victim;
      expect(
        await fs.readFile(
          path.join(workspace, '.qwen/skills/foo/a.txt'),
          'utf8',
        ),
      ).toBe('must survive');
    } finally {
      release();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  // 【補足】Contents API 呼び出しの後に世代（generation）が閉じた場合、git clone を開始せずに
  // WorkspaceGenerationClosedError で中断することを検証する（退役済みランタイムで外部プロセスを起こさない）。
  it('does not start git when the generation is already closed', async () => {
    const workspace = await temporary();
    let closed = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        closed = true;
        return new Response('rate limited', { status: 429 });
      }),
    );
    execFileMock.mockImplementation((...args: unknown[]) => {
      const callback = args[3] as (
        error: Error | null,
        stdout: string,
        stderr: string,
      ) => void;
      callback(null, '', '');
    });
    const generationClosed = () => {
      if (closed) {
        const error = new Error('generation closed');
        error.name = 'WorkspaceGenerationClosedError';
        throw error;
      }
    };
    await expect(
      installWorkspaceSkill(
        workspace,
        {
          name: 'foo',
          scope: 'workspace',
          source: {
            type: 'github',
            url: 'https://github.com/owner/repo/blob/main/skills/foo/SKILL.md',
          },
        },
        undefined,
        generationClosed,
      ),
    ).rejects.toMatchObject({ name: 'WorkspaceGenerationClosedError' });
    expect(execFileMock).not.toHaveBeenCalled();
  });

  // 【補足】git clone 完了直後に世代が閉じた場合、クローン結果（qwen-skill-git- 一時ディレクトリ）を
  // readdir で走査する前に中断することを検証する。fs.readdir をスパイして走査先を記録している。
  it('stops the git fallback when the generation closes during the clone', async () => {
    const workspace = await temporary();
    const fixture = await temporary();
    await fs.mkdir(path.join(fixture, 'skills/foo'), { recursive: true });
    await fs.writeFile(
      path.join(fixture, 'skills/foo/SKILL.md'),
      markdown('foo'),
    );
    let closed = false;
    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        const operation =
          args[0] === 'clone'
            ? fs.cp(fixture, args[args.length - 1], { recursive: true })
            : Promise.resolve();
        void operation.then(
          () => {
            if (args[0] === 'clone') closed = true;
            callback(null, '', '');
          },
          (error: Error) => callback(error, '', ''),
        );
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('rate limited', { status: 429 })),
    );
    const generationClosed = () => {
      if (closed) {
        const error = new Error('generation closed');
        error.name = 'WorkspaceGenerationClosedError';
        throw error;
      }
    };
    const readdirTargets: string[] = [];
    const nativeReaddir = fs.readdir.bind(fs);
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(((
      ...args: Parameters<typeof fs.readdir>
    ) => {
      readdirTargets.push(String(args[0]));
      return nativeReaddir(...args);
    }) as typeof fs.readdir);
    try {
      await expect(
        installWorkspaceSkill(
          workspace,
          {
            name: 'foo',
            scope: 'workspace',
            source: {
              type: 'github',
              url: 'https://github.com/owner/repo/blob/main/skills/foo/SKILL.md',
            },
          },
          undefined,
          generationClosed,
        ),
      ).rejects.toMatchObject({ name: 'WorkspaceGenerationClosedError' });
      expect(
        readdirTargets.filter((target) =>
          target
            .split(path.sep)
            .some((segment) => segment.startsWith('qwen-skill-git-')),
        ),
      ).toEqual([]);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  // 【補足】API トークンが 401 で拒否されても、公開リポジトリとして git フォールバックで取得できること、
  // そして git の引数・環境変数にトークンを渡さず、QWEN_SERVER_TOKEN 等のサーバー秘密情報も
  // 子プロセス環境から除外する一方、PATH / HOME / プロキシ設定と GIT_TERMINAL_PROMPT=0
  // （対話的な認証プロンプトを出さない）は渡すことを検証する。
  it('keeps public git fallback independent of a rejected API token', async () => {
    const workspace = await temporary();
    const fixture = await temporary();
    await fs.mkdir(path.join(fixture, 'skills/foo'), { recursive: true });
    await fs.writeFile(
      path.join(fixture, 'skills/foo/SKILL.md'),
      markdown('foo'),
    );
    execFileMock.mockImplementation(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        const operation =
          args[0] === 'clone'
            ? fs.cp(fixture, args[args.length - 1], { recursive: true })
            : Promise.resolve();
        void operation.then(
          () => callback(null, '', ''),
          (error: Error) => callback(error, '', ''),
        );
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('denied', { status: 401 })),
    );
    const token = 'ghp_TEST_TOKEN';
    vi.stubEnv('QWEN_SERVER_TOKEN', 'qwen-server-bearer');
    vi.stubEnv('https_proxy', 'http://proxy.invalid:8080');
    await installWorkspaceSkill(
      workspace,
      {
        name: 'foo',
        scope: 'workspace',
        source: {
          type: 'github',
          url: 'https://github.com/owner/repo/blob/main/skills/foo/SKILL.md',
        },
      },
      token,
    );
    expect(
      await fs.readFile(
        path.join(workspace, '.qwen/skills/foo/SKILL.md'),
        'utf8',
      ),
    ).toBe(markdown('foo'));
    expect(execFileMock).toHaveBeenCalledTimes(2);
    for (const [, argv, options] of execFileMock.mock.calls) {
      expect(JSON.stringify([argv, options])).not.toContain(token);
      const env = (options as { env: NodeJS.ProcessEnv }).env;
      expect(env).toMatchObject({
        GIT_TERMINAL_PROMPT: '0',
        https_proxy: 'http://proxy.invalid:8080',
      });
      expect(env['PATH']).toBe(process.env['PATH']);
      expect(env['HOME']).toBe(process.env['HOME']);
      expect(env['QWEN_SERVER_TOKEN']).toBeUndefined();
    }
  });

  // 【補足】Date.now を固定して、同じスキル名（スコープ違いだが同じ置き場）のインストールが
  // 同一タイムスタンプのバックアップ名を共有しても、失敗したインストールの巻き戻しで
  // 元のスキルが正しく復元されることを検証する（バックアップ名の衝突による取り違えの防止）。
  it('restores the original Skill when aliased installs share a backup timestamp', async () => {
    const workspace = await temporary();
    const source = await temporary();
    const invalid = await temporary();
    await fs.writeFile(path.join(source, 'SKILL.md'), markdown('foo'));
    await fs.writeFile(path.join(invalid, 'SKILL.md'), markdown('other'));
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = path.join(workspace, '.qwen');
    vi.spyOn(Date, 'now').mockReturnValue(1_785_000_000_000);
    const destination = path.join(workspace, '.qwen', 'skills', 'foo');
    let release!: () => void;
    let parked!: () => void;
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      parked = resolve;
    });
    try {
      await installWorkspaceSkill(workspace, {
        name: 'foo',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      });
      const original = await fs.readFile(
        path.join(destination, 'SKILL.md'),
        'utf8',
      );
      const nativeRename = fs.rename.bind(fs);
      vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (
          String(from).includes('.installing-') &&
          String(to) === destination
        ) {
          parked();
          await pause;
          throw new Error('commit failed');
        }
        await nativeRename(from, to);
      });
      const victim = installWorkspaceSkill(workspace, {
        name: 'foo',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      });
      await ready;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(
          installWorkspaceSkill(workspace, {
            name: 'foo',
            scope: 'global',
            source: { type: 'folder', path: invalid },
          }),
        ).rejects.toMatchObject({ code: 'skill_name_mismatch' });
      }
      release();
      await expect(victim).rejects.toThrow('commit failed');
      await expect(
        fs.readFile(path.join(destination, 'SKILL.md'), 'utf8'),
      ).resolves.toBe(original);
    } finally {
      release();
      vi.restoreAllMocks();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  // 【補足】ディレクトリ名に埋め込まれた pid で所有者の生死を判定し、死んだプロセス（ESRCH）の
  // 残骸は回収、生きているプロセスの成果物は残すことを検証する。process.kill をスパイして判定を制御する。
  it('reclaims dead-owner install artifacts and keeps a live peer artifact', async () => {
    const workspace = await temporary();
    const source = await temporary();
    await fs.writeFile(path.join(source, 'SKILL.md'), markdown('foo'));
    const workDir = path.join(workspace, '.qwen');
    await fs.mkdir(workDir, { recursive: true });
    const live = path.join(workDir, '.skills-foo.installing-55555-live');
    const dead = path.join(workDir, '.skills-foo.installing-424242-dead');
    await fs.mkdir(live);
    await fs.mkdir(dead);
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid: number) => {
      if (pid === 424242) {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      }
      return true;
    });

    try {
      await installWorkspaceSkill(workspace, {
        name: 'foo',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      });
      expect((await fs.lstat(live)).isDirectory()).toBe(true);
      await expect(fs.access(dead)).rejects.toThrow();
    } finally {
      kill.mockRestore();
    }
  });

  // 【補足】ステージングディレクトリは mkdir 完了「前」に生存中の成果物として登録される必要がある。
  // mkdir 直後で処理を止め、その間に別インストールの掃除が走ってもステージングが消されず、
  // 先行インストールが正常に完了することを検証する（登録と作成の間の競合状態の防止）。
  it('registers the staging directory before it exists on disk', async () => {
    const workspace = await temporary();
    const source = await temporary();
    const invalid = await temporary();
    await fs.writeFile(path.join(source, 'SKILL.md'), markdown('foo'));
    await fs.writeFile(path.join(source, 'a.txt'), 'must survive');
    await fs.writeFile(path.join(invalid, 'SKILL.md'), markdown('other'));
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = path.join(workspace, '.qwen');
    const nativeMkdir = fs.mkdir.bind(fs);
    let staging = '';
    let parked!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      parked = resolve;
    });
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    let parkedOnce = false;
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(((
      ...args: Parameters<typeof fs.mkdir>
    ) =>
      Promise.resolve(nativeMkdir(...args)).then(async (created) => {
        const target = String(args[0]);
        if (!parkedOnce && target.includes('.skills-foo.installing-')) {
          parkedOnce = true;
          staging = target;
          parked();
          await pause;
        }
        return created;
      })) as typeof fs.mkdir);
    try {
      const victim = installWorkspaceSkill(workspace, {
        name: 'foo',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      });
      await ready;
      await expect(
        installWorkspaceSkill(workspace, {
          name: 'foo',
          scope: 'global',
          source: { type: 'folder', path: invalid },
        }),
      ).rejects.toMatchObject({ code: 'skill_name_mismatch' });
      expect((await fs.lstat(staging)).isDirectory()).toBe(true);
      release();
      await victim;
      expect(
        (await fs.readdir(path.join(workspace, '.qwen/skills/foo'))).sort(),
      ).toEqual(['SKILL.md', 'a.txt']);
    } finally {
      release();
      mkdirSpy.mockRestore();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  // 【補足】ステージング中に先にコピーしたファイルが消えた（2 つ目のコピー時に 1 つ目を削除）場合、
  // 不完全なパッケージを公開せず 500 skill_staging_failed で拒否し、インストール先も作らないことを検証する。
  it('rejects a package whose staged file disappears before commit', async () => {
    const workspace = await temporary();
    const source = await temporary();
    await fs.writeFile(path.join(source, 'SKILL.md'), markdown('foo'));
    await fs.writeFile(path.join(source, 'a.txt'), 'must survive');
    const nativeCopyFile = fs.copyFile.bind(fs);
    const staged: string[] = [];
    const copyFile = vi
      .spyOn(fs, 'copyFile')
      .mockImplementation(async (from, to) => {
        await nativeCopyFile(from, to);
        staged.push(String(to));
        const [first] = staged;
        if (staged.length === 2 && first) await fs.rm(first);
      });

    try {
      await expect(
        installWorkspaceSkill(workspace, {
          name: 'foo',
          scope: 'workspace',
          source: { type: 'folder', path: source },
        }),
      ).rejects.toMatchObject({
        code: 'skill_staging_failed',
        statusCode: 500,
      });
      await expect(
        fs.access(path.join(workspace, '.qwen/skills/foo')),
      ).rejects.toThrow();
    } finally {
      copyFile.mockRestore();
    }
  });
});
