// 【補足】このファイルの役割: workspace-skill-management.ts の installWorkspaceSkill /
// deleteWorkspaceSkill（Web Shell 等からのスキル管理 API の実体）の単体テスト。
// 4 種類のインストール元（フォルダ / base64 ZIP / GitHub URL / prepared-zip のうち前 3 つ）について、
// - 入力検証（スキル名・パス・URL・ref・base64）をディスクや通信に触れる前に行うこと
// - サイズ・ファイル数上限（1 ファイル 32MiB / 合計 64MiB / 2000 件 / ZIP 本体 7,864,071 バイト）
// - エラーの分類（利用者入力の問題 = 400 系、サーバー側障害 = 500 skill_staging_failed、GitHub 障害 = 502）
// - 置き換え時のバックアップ/ロールバック、世代（generation）終了時の中断
// を検証する。呼び出し元は workspace-service/index.ts（installWorkspaceSkill / deleteWorkspaceSkill）。
// prepared-zip 経路は workspace-skill-archive.test.ts、回復系は workspace-skill-management-recovery.test.ts。
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough, Readable } from 'node:stream';

import archiver from 'archiver';
import { Storage } from '@qwen-code/qwen-code-core';
import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { ZipFile, type Entry } from 'yauzl';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import {
  deleteWorkspaceSkill,
  installWorkspaceSkill,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_PACKAGE_BYTES,
  MAX_ZIP_ARCHIVE_BYTES,
} from './workspace-skill-management.js';

// 【補足】stream/promises の pipeline をラップし、failNextPipeline を true にすると次の 1 回だけ
// ENOSPC（ディスク容量不足）で失敗させる。ステージング書き込み障害の再現に使う。
// vi.hoisted で作った共有オブジェクトなので、vi.mock のファクトリ内からも参照できる。
const streamPromises = vi.hoisted(() => ({ failNextPipeline: false }));
vi.mock('node:stream/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:stream/promises')>();
  return {
    ...actual,
    pipeline: vi.fn((...args: unknown[]) => {
      if (streamPromises.failNextPipeline) {
        streamPromises.failNextPipeline = false;
        return Promise.reject(
          Object.assign(new Error('no space left on device'), {
            code: 'ENOSPC',
          }),
        );
      }
      return (actual.pipeline as (...inner: unknown[]) => Promise<unknown>)(
        ...args,
      );
    }),
  };
});

const temporaryDirectories: string[] = [];

// 【補足】指定名の SKILL.md 本文（YAML フロントマター付き Markdown）を返す。
function skillMarkdown(name: string): string {
  return `---\nname: ${name}\ndescription: Test skill\n---\n\nInstructions.\n`;
}

// 【補足】ファイル名→内容のマップから ZIP を作り、base64 文字列で返す（zip ソース用）。
async function zip(files: Record<string, string>): Promise<string> {
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => chunks.push(chunk));
  const archive = archiver('zip');
  archive.pipe(output);
  for (const [name, content] of Object.entries(files)) {
    archive.append(content, { name });
  }
  const complete = new Promise<void>((resolve, reject) => {
    output.on('end', resolve);
    output.on('error', reject);
    archive.on('error', reject);
  });
  await archive.finalize();
  await complete;
  return Buffer.concat(chunks).toString('base64');
}

// 【補足】指定バイト数のゼロ埋めデータを 64KiB ずつ供給する読み取りストリーム（巨大データをメモリに載せない）。
function zeroStream(bytes: number): Readable {
  let remaining = bytes;
  return new Readable({
    read() {
      if (remaining === 0) {
        this.push(null);
        return;
      }
      const size = Math.min(remaining, 64 * 1024);
      remaining -= size;
      this.push(Buffer.alloc(size));
    },
  });
}

// 【補足】サイズ指定（bytes）付きのエントリで ZIP を作る。最大圧縮（level 9）でゼロ埋めデータを
// 小さく圧縮し、「圧縮後は小さいが展開すると巨大」な ZIP を作れる（上限検査のテスト用）。
async function zipSized(
  files: Array<{ name: string; content?: string; bytes?: number }>,
): Promise<string> {
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => chunks.push(chunk));
  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.pipe(output);
  for (const file of files) {
    archive.append(
      file.bytes === undefined ? (file.content ?? '') : zeroStream(file.bytes),
      { name: file.name },
    );
  }
  const complete = new Promise<void>((resolve, reject) => {
    output.on('end', resolve);
    output.on('error', reject);
    archive.on('error', reject);
  });
  await archive.finalize();
  await complete;
  return Buffer.concat(chunks).toString('base64');
}

// 【補足】ZIP の各構造（ローカルファイルヘッダー 0x04034b50 / 中央ディレクトリ 0x02014b50 /
// 終端レコード 0x06054b50）を手で組み立て、圧縮方式 deflate（8）なのに中身が 0xff の
// 不正なデータという、展開時に必ず失敗する ZIP を作る。
function zipWithInvalidDeflate(name: string): string {
  const fileName = Buffer.from(name);
  const payload = Buffer.alloc(64, 0xff);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(payload.length, 22);
  local.writeUInt16LE(fileName.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(payload.length, 24);
  central.writeUInt16LE(fileName.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + fileName.length, 12);
  end.writeUInt32LE(local.length + fileName.length + payload.length, 16);
  return Buffer.concat([
    local,
    fileName,
    payload,
    central,
    fileName,
    end,
  ]).toString('base64');
}

// 【補足】truncate で実データを書かずに見かけのサイズだけ大きいスパースファイルを作る
// （上限超えファイルをディスク消費なしで用意するため）。
async function createSparseFile(filePath: string, size: number): Promise<void> {
  const handle = await fs.open(filePath, 'w');
  try {
    await handle.truncate(size);
  } finally {
    await handle.close();
  }
}

// 【補足】GitHub Contents API のレスポンス（SKILL.md 1 件だけの一覧）を模した Response。
function githubSkillListing(): Response {
  return new Response(
    JSON.stringify([
      {
        name: 'SKILL.md',
        path: 'SKILL.md',
        type: 'file',
        download_url:
          'https://raw.githubusercontent.com/owner/repo/main/SKILL.md',
      },
    ]),
    { status: 200 },
  );
}

// 【補足】失敗したインストールの痕跡（.installing- / .backup- ディレクトリや
// スキルディレクトリ本体）が残っていないことを確認する共通アサーション。
async function expectNoPartialInstall(
  workspace: string,
  skillName: string,
): Promise<void> {
  const qwen = path.join(workspace, '.qwen');
  const entries = await fs
    .readdir(qwen)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
  expect(
    entries.filter(
      (entry) => entry.includes('.installing-') || entry.includes('.backup-'),
    ),
  ).toEqual([]);
  await expect(
    fs.access(path.join(qwen, 'skills', skillName)),
  ).rejects.toThrow();
}

async function temporaryDirectory(label: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), label));
  temporaryDirectories.push(directory);
  return directory;
}

// 【補足】各テスト後にグローバルスタブ（fetch 等）・スパイを元に戻し、一時ディレクトリを削除する。
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  streamPromises.failNextPipeline = false;
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

describe('workspace Skill management', () => {
  // 【補足】フォルダからの基本的なインストール（サブディレクトリ含む）と削除の往復を検証する。
  it('installs folder files into the workspace and deletes them', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.mkdir(path.join(source, 'references'));
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('demo-skill'),
    );
    await fs.writeFile(
      path.join(source, 'references', 'example.md'),
      'example',
    );

    const result = await installWorkspaceSkill(workspace, {
      name: 'demo-skill',
      scope: 'workspace',
      source: { type: 'folder', path: source },
    });

    expect(result.installedPath).toBe(
      path.join(workspace, '.qwen', 'skills', 'demo-skill', 'SKILL.md'),
    );
    expect(
      await fs.readFile(
        path.join(
          workspace,
          '.qwen',
          'skills',
          'demo-skill',
          'references',
          'example.md',
        ),
        'utf8',
      ),
    ).toBe('example');

    await deleteWorkspaceSkill(
      workspace,
      'workspace',
      'demo-skill',
      result.installedPath!,
    );
    await expect(
      fs.access(path.dirname(result.installedPath!)),
    ).rejects.toThrow();
  });

  // 【補足】ワークスペース自体をインストール元フォルダにした場合に、インストール処理が作る
  // .qwen 配下のステージングディレクトリを自分自身にコピーしてしまわない（自己コピー防止）ことを検証する。
  it('does not copy its own staging directory into a folder package', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    await fs.writeFile(path.join(workspace, 'SKILL.md'), skillMarkdown('self'));
    await fs.writeFile(path.join(workspace, 'A0.txt'), 'must survive');

    // Force the source walk to descend into .qwen after the two root files
    // are staged, which is the order that exposes the self-copy.
    //
    // 日本語
    // ルートの 2 ファイルがステージングされた後でソース走査が .qwen に降りるよう強制する。
    // この順序が自己コピーの問題を露呈させる。
    const nativeReaddir = fs.readdir.bind(fs);
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(((
      ...args: Parameters<typeof fs.readdir>
    ) =>
      Promise.resolve(nativeReaddir(...args)).then((entries) => {
        if (String(args[0]) !== workspace || !Array.isArray(entries)) {
          return entries;
        }
        const nameOf = (entry: unknown) =>
          typeof entry === 'string' ? entry : (entry as { name: string }).name;
        return [...entries].sort((left, right) => {
          if (nameOf(left) === '.qwen') return 1;
          if (nameOf(right) === '.qwen') return -1;
          return 0;
        });
      })) as typeof fs.readdir);

    try {
      await installWorkspaceSkill(workspace, {
        name: 'self',
        scope: 'workspace',
        source: { type: 'folder', path: workspace },
      });
    } finally {
      readdirSpy.mockRestore();
    }

    const entries = (
      await fs.readdir(path.join(workspace, '.qwen', 'skills', 'self'), {
        recursive: true,
      })
    ).map(String);
    expect(entries.filter((entry) => entry.includes('.installing-'))).toEqual(
      [],
    );
    expect(entries.some((entry) => entry.startsWith('.qwen'))).toBe(false);
    expect(entries.sort()).toEqual(['A0.txt', 'SKILL.md']);
  });

  // 【補足】3 回目の世代チェックで世代が閉じた場合、.qwen ディレクトリすら作らずに中断する
  // （退役したランタイムがディスクに書き込まない）ことを検証する。
  it('does not create Skill directories after the generation closes', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('demo-skill'),
    );
    let checks = 0;

    await expect(
      installWorkspaceSkill(
        workspace,
        {
          name: 'demo-skill',
          scope: 'workspace',
          source: { type: 'folder', path: source },
        },
        undefined,
        () => {
          checks += 1;
          if (checks === 3) throw new Error('generation closed');
        },
      ),
    ).rejects.toThrow('generation closed');

    await expect(fs.access(path.join(workspace, '.qwen'))).rejects.toThrow();
  });

  // 【補足】global スコープの ZIP インストール先がグローバル Qwen ディレクトリ（Storage.getGlobalQwenDir
  // をスパイで差し替え）配下になること、ZIP 内の単一ラッパーディレクトリ（zip-skill/）が剥がされ、
  // __MACOSX や .DS_Store などの macOS メタデータが無視されることを検証する。
  it('installs a ZIP into the global Skill directory', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const globalDirectory = await temporaryDirectory('qwen-skill-global-');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(globalDirectory);

    const result = await installWorkspaceSkill(workspace, {
      name: 'zip-skill',
      scope: 'global',
      source: {
        type: 'zip',
        contentBase64: await zip({
          'zip-skill/SKILL.md': skillMarkdown('zip-skill'),
          'zip-skill/assets/data.txt': 'data',
          '__MACOSX/zip-skill/._SKILL.md': 'finder metadata',
          'zip-skill/.DS_Store': 'finder metadata',
        }),
      },
    });

    expect(result.installedPath).toBe(
      path.join(globalDirectory, 'skills', 'zip-skill', 'SKILL.md'),
    );
    await expect(fs.readFile(result.installedPath!, 'utf8')).resolves.toContain(
      'name: zip-skill',
    );
  });

  // 【補足】GitHub の SKILL.md URL からのインストール。Contents API で一覧を取得し（トークンは
  // Authorization: Bearer ヘッダーで送る）、download_url から本文を取得する 2 回の fetch を検証する。
  it('installs a Skill from a GitHub SKILL.md URL', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify([
              {
                name: 'SKILL.md',
                path: 'SKILL.md',
                type: 'file',
                download_url:
                  'https://raw.githubusercontent.com/owner/repo/main/SKILL.md',
              },
            ]),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(
          new Response(skillMarkdown('github-skill'), { status: 200 }),
        ),
    );

    const result = await installWorkspaceSkill(
      workspace,
      {
        name: 'github-skill',
        scope: 'workspace',
        source: {
          type: 'github',
          url: 'https://github.com/owner/repo/blob/main/SKILL.md',
        },
      },
      'github-token',
    );

    await expect(fs.readFile(result.installedPath!, 'utf8')).resolves.toContain(
      'name: github-skill',
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      'https://api.github.com/repos/owner/repo/contents?ref=main',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer github-token',
        }),
      }),
    );
  });

  // 【補足】Contents API が 404 のとき、URL・ブランチ・パスの確認を促すメッセージで 404 を返すこと。
  it('explains when a GitHub Skill path does not exist', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(null, { status: 404 })),
    );

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'missing-skill',
        scope: 'workspace',
        source: {
          type: 'github',
          url: 'https://github.com/owner/repo/blob/main/missing/SKILL.md',
        },
      }),
    ).rejects.toMatchObject({
      code: 'github_api_failed',
      message: expect.stringContaining('repository URL, branch, and path'),
      statusCode: 404,
    });
  });

  // 【補足】ファイル本文の取得が 403 のとき、「非公開か API レート制限」の可能性を説明し 502 を返すこと。
  it('explains when GitHub denies access to a Skill file', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify([
              {
                name: 'SKILL.md',
                path: 'SKILL.md',
                type: 'file',
                download_url:
                  'https://raw.githubusercontent.com/owner/repo/main/SKILL.md',
              },
            ]),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(new Response(null, { status: 403 })),
    );

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'private-skill',
        scope: 'workspace',
        source: {
          type: 'github',
          url: 'https://github.com/owner/repo/blob/main/SKILL.md',
        },
      }),
    ).rejects.toMatchObject({
      code: 'github_skill_download_failed',
      message: expect.stringContaining('private or API rate-limited'),
      statusCode: 502,
    });
  });

  // 【補足】ファイル本文の取得が 401 / 429 のとき、それぞれ認証失敗・レート制限超過と説明し 502 を返すこと。
  it.each([
    [401, 'authentication failed'],
    [429, 'rate limit exceeded'],
  ])(
    'explains GitHub Skill file HTTP %i failures',
    async (status, expectedMessage) => {
      const workspace = await temporaryDirectory('qwen-skill-workspace-');
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify([
                {
                  name: 'SKILL.md',
                  path: 'SKILL.md',
                  type: 'file',
                  download_url:
                    'https://raw.githubusercontent.com/owner/repo/main/SKILL.md',
                },
              ]),
              { status: 200 },
            ),
          )
          .mockResolvedValueOnce(new Response(null, { status })),
      );

      await expect(
        installWorkspaceSkill(workspace, {
          name: 'unavailable-skill',
          scope: 'workspace',
          source: {
            type: 'github',
            url: 'https://github.com/owner/repo/blob/main/SKILL.md',
          },
        }),
      ).rejects.toMatchObject({
        code: 'github_skill_download_failed',
        message: expect.stringContaining(expectedMessage),
        statusCode: 502,
      });
    },
  );

  // 【補足】257 文字のスキル名は、ソースを読む前に invalid_skill_name で拒否されること（上限 256 文字）。
  it('rejects an oversized Skill name before reading its source', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(path.join(source, 'SKILL.md'), skillMarkdown('demo'));

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'x'.repeat(257),
        scope: 'workspace',
        source: { type: 'folder', path: source },
      }),
    ).rejects.toMatchObject({ code: 'invalid_skill_name' });
  });

  // 【補足】再インストール時の作業用ディレクトリ名（.backup-<pid>-<token> / .installing-…）と
  // 同じ形のスキル名は拒否されること。ソースは存在しないパスなので、ソースを読む前に検証していることも分かる。
  it('rejects install-artifact-shaped Skill names before reading their source', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = path.join(workspace, 'missing-source');

    // Names shaped exactly like reinstall artifacts are skipped by the
    // skill loaders, so creating one must fail loudly instead of reporting
    // success for a skill that would never load.
    //
    // 日本語
    // 再インストール時の成果物とまったく同じ形の名前はスキルローダーにスキップされるので、
    // そうしたスキルを作成しようとした場合は、決して読み込まれないスキルを「成功」と報告するのではなく、
    // はっきりと失敗させなければならない。
    for (const name of [
      'foo.backup-1-2',
      'foo.installing-12345-67890',
      '.probe.installing-123456',
      '.foo.backup-abc123',
    ]) {
      await expect(
        installWorkspaceSkill(workspace, {
          name,
          scope: 'workspace',
          source: { type: 'folder', path: source },
        }),
      ).rejects.toMatchObject({
        code: 'invalid_skill_name',
        message: expect.stringContaining('reserved install-artifact suffix'),
      });
    }
  });

  // 【補足】予約サフィックスに似ているが成果物の形ではない名前（区切りが違う、末尾に余分な部分がある等）は
  // 誤って拒否せず、正常にインストールできること（過剰な拒否の防止）。
  it('accepts non-artifact Skill names near the reserved install suffix', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');

    for (const name of [
      'foo-backup-1-2',
      'foo.backup.notes',
      'foo.backup-1_2',
      'foo.backup-1-2-extra',
      'release.installing-notes',
      'db.backup-2024',
      'db.backup-2024-1234-archive',
    ]) {
      await fs.writeFile(path.join(source, 'SKILL.md'), skillMarkdown(name));

      await expect(
        installWorkspaceSkill(workspace, {
          name,
          scope: 'workspace',
          source: { type: 'folder', path: source },
        }),
      ).resolves.toMatchObject({ skillName: name });
    }
  });

  // 【補足】成果物形の名前（.probe.installing-123456）を拒否した後でも、元の名前（probe）の
  // インストールが完全に行われ、skills 配下に余計なディレクトリが残らないことを検証する。
  it('keeps the base Skill install whole after rejecting an artifact-shaped name', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const artifact = await temporaryDirectory('qwen-skill-source-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(artifact, 'SKILL.md'),
      skillMarkdown('.probe.installing-123456'),
    );
    await fs.writeFile(path.join(source, 'SKILL.md'), skillMarkdown('probe'));

    await expect(
      installWorkspaceSkill(workspace, {
        name: '.probe.installing-123456',
        scope: 'workspace',
        source: { type: 'folder', path: artifact },
      }),
    ).rejects.toMatchObject({ code: 'invalid_skill_name' });

    const installed = await installWorkspaceSkill(workspace, {
      name: 'probe',
      scope: 'workspace',
      source: { type: 'folder', path: source },
    });
    await expect(
      fs.readFile(installed.installedPath!, 'utf8'),
    ).resolves.toContain('name: probe');
    expect(
      (await fs.readdir(path.join(workspace, '.qwen', 'skills'))).sort(),
    ).toEqual(['probe']);
  });

  // 【補足】相対パスのフォルダ指定は、ファイルを読む前に拒否されること（パス解決の曖昧さ・トラバーサル対策）。
  it('rejects relative folder paths before reading files', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'unsafe-skill',
        scope: 'workspace',
        source: { type: 'folder', path: '../unsafe-skill' },
      }),
    ).rejects.toThrow('must be absolute');
  });

  // 【補足】不正文字を含む/空の base64 は、スキルディレクトリを作る前に invalid_skill_source で拒否されること。
  it.each([
    ['invalid characters', 'not base64!'],
    ['an empty string', ''],
  ])(
    'rejects ZIP base64 with %s before creating Skill directories',
    async (_label, contentBase64) => {
      const workspace = await temporaryDirectory('qwen-skill-workspace-');

      await expect(
        installWorkspaceSkill(workspace, {
          name: 'bad-zip',
          scope: 'workspace',
          source: { type: 'zip', contentBase64 },
        }),
      ).rejects.toMatchObject({ code: 'invalid_skill_source' });

      await expect(fs.access(path.join(workspace, '.qwen'))).rejects.toThrow();
    },
  );

  // 【補足】URL として解釈できない文字列は invalid_skill_source として報告されること。
  it('reports malformed GitHub URLs as invalid sources', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'invalid-source',
        scope: 'workspace',
        source: { type: 'github', url: 'not a URL' },
      }),
    ).rejects.toMatchObject({ code: 'invalid_skill_source' });
  });

  // 【補足】`--upload-pack` のようにハイフンで始まる ref（git のオプションとして解釈され得る、
  // 引数インジェクション）は、通信前に拒否されること。URL エンコードされた空白入りも同様。
  it.each(['--upload-pack', 'main%20--upload-pack'])(
    'rejects unsafe GitHub ref %s before making a request',
    async (ref) => {
      const workspace = await temporaryDirectory('qwen-skill-workspace-');
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      await expect(
        installWorkspaceSkill(workspace, {
          name: 'invalid-ref',
          scope: 'workspace',
          source: {
            type: 'github',
            url: `https://github.com/owner/repo/blob/${ref}/SKILL.md`,
          },
        }),
      ).rejects.toMatchObject({ code: 'invalid_skill_source' });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  // 【補足】GitHub パス中の `..%2F..`（エンコードされたパストラバーサル）は通信前に拒否されること。
  it('rejects traversal in a GitHub Skill path before making a request', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'invalid-path',
        scope: 'workspace',
        source: {
          type: 'github',
          url: 'https://github.com/owner/repo/blob/main/..%2F../users/SKILL.md',
        },
      }),
    ).rejects.toMatchObject({ code: 'invalid_skill_source' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】GitHub からの 1 ファイルが旧上限 2MiB を超えていても（現在の上限 32MiB 以内なら）
  // インストールできること。
  it('installs a GitHub Skill file above the previous 2 MiB cap', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const payload = Buffer.from(
      skillMarkdown('sized-skill').padEnd(2 * 1024 * 1024 + 1, 'x'),
    );
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(githubSkillListing())
        .mockResolvedValueOnce(new Response(body, { status: 200 })),
    );

    const result = await installWorkspaceSkill(workspace, {
      name: 'sized-skill',
      scope: 'workspace',
      source: {
        type: 'github',
        url: 'https://github.com/owner/repo/blob/main/SKILL.md',
      },
    });

    await expect(fs.stat(result.installedPath!)).resolves.toMatchObject({
      size: payload.length,
    });
  });

  // 【補足】content-length ヘッダーが上限（32MiB）を超えていれば、本文を読む（getReader）前に
  // 413 で拒否し、途中のインストール痕跡も残さないことを検証する（無駄な受信の防止）。
  // fetch の戻り値は必要なプロパティだけを持つ簡易オブジェクトで代用している。
  it('rejects a GitHub Skill file from content-length before reading it', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    let read = false;
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(githubSkillListing())
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === 'content-length'
                ? String(MAX_FILE_BYTES + 1)
                : null,
          },
          body: {
            cancel: async () => undefined,
            getReader: () => {
              read = true;
              throw new Error('body should not be read');
            },
          },
        }),
    );

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'large-github-skill',
        scope: 'workspace',
        source: {
          type: 'github',
          url: 'https://github.com/owner/repo/blob/main/SKILL.md',
        },
      }),
    ).rejects.toMatchObject({
      code: 'skill_package_too_large',
      message: 'Skill file is too large',
      statusCode: 413,
    });
    expect(read).toBe(false);
    await expectNoPartialInstall(workspace, 'large-github-skill');
  });

  // 【補足】content-length が無く、受信中に 1 ファイル上限を 1 バイト超えた場合、本文ストリームを
  // キャンセル（cancel）して 413 で拒否することを検証する（境界値 + 受信中断）。
  it('cancels a GitHub Skill file one byte over the per-file cap', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (cancelled) return;
        controller.enqueue(new Uint8Array(MAX_FILE_BYTES + 1));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(githubSkillListing())
        .mockResolvedValueOnce(new Response(body, { status: 200 })),
    );

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'large-github-skill',
        scope: 'workspace',
        source: {
          type: 'github',
          url: 'https://github.com/owner/repo/blob/main/SKILL.md',
        },
      }),
    ).rejects.toMatchObject({
      code: 'skill_package_too_large',
      message: 'Skill file is too large',
      statusCode: 413,
    });
    expect(cancelled).toBe(true);
    await expectNoPartialInstall(workspace, 'large-github-skill');
  });

  // 【補足】インストール元フォルダ自体がシンボリックリンクの場合は invalid_skill_folder で拒否すること
  // （リンク経由で意図しない場所を読み込むのを防ぐ）。
  it('rejects a symbolic link as the source folder', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    const sourceLink = path.join(workspace, 'source-link');
    await fs.writeFile(path.join(source, 'SKILL.md'), skillMarkdown('linked'));
    await fs.symlink(source, sourceLink);

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'linked',
        scope: 'workspace',
        source: { type: 'folder', path: sourceLink },
      }),
    ).rejects.toMatchObject({ code: 'invalid_skill_folder' });
  });

  // 【補足】ステージング先（コピー先 dest）への書き込みが ENOSPC で失敗した場合は、
  // 利用者の入力の問題ではないので 500 skill_staging_failed になることを検証する。
  it('reports a staging disk fault as a server error', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('staging-fault'),
    );
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (_source, target) => {
      throw Object.assign(new Error('no space left on device'), {
        code: 'ENOSPC',
        dest: String(target),
      });
    });

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'staging-fault',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      }),
    ).rejects.toMatchObject({
      code: 'skill_staging_failed',
      statusCode: 500,
    });
  });

  // 【補足】エラーの path がコピー元（ソース側）を指す EIO は、利用者が指定したフォルダの問題として
  // 400 invalid_skill_folder のまま扱うことを検証する（エラーの責任分界）。
  it('keeps a source-side errno on the invalid-input path', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    const sourceFile = path.join(source, 'SKILL.md');
    await fs.writeFile(sourceFile, skillMarkdown('source-fault'));
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (_source, target) => {
      throw Object.assign(new Error('input/output error'), {
        code: 'EIO',
        path: sourceFile,
        dest: String(target),
      });
    });

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'source-fault',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      }),
    ).rejects.toMatchObject({ code: 'invalid_skill_folder', statusCode: 400 });
  });

  // 【補足】ステージング側の EACCES / EPERM（権限不足）は 500 skill_staging_failed になること。
  // ここでは path がソースを指していても、ソースへの access が成功するのでステージング側の問題と判定される【推測】。
  it.each(['EACCES', 'EPERM'])(
    'reports a staging permission fault (%s) as a server error',
    async (code) => {
      const workspace = await temporaryDirectory('qwen-skill-workspace-');
      const source = await temporaryDirectory('qwen-skill-source-');
      await fs.writeFile(
        path.join(source, 'SKILL.md'),
        skillMarkdown('staging-permission'),
      );
      vi.spyOn(fs, 'copyFile').mockImplementationOnce(
        async (_source, target) => {
          throw Object.assign(new Error('permission denied'), {
            code,
            path: String(_source),
            dest: String(target),
          });
        },
      );

      await expect(
        installWorkspaceSkill(workspace, {
          name: 'staging-permission',
          scope: 'workspace',
          source: { type: 'folder', path: source },
        }),
      ).rejects.toMatchObject({
        code: 'skill_staging_failed',
        statusCode: 500,
      });
    },
  );

  // 【補足】ソースへの access も EACCES で失敗する（ソースが読めない）場合は、権限エラーでも
  // 400 invalid_skill_folder として利用者側の問題に分類することを検証する。
  it('keeps a source-side permission errno on the invalid-input path', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    const sourceFile = path.join(source, 'SKILL.md');
    await fs.writeFile(sourceFile, skillMarkdown('source-permission'));
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (_source, target) => {
      throw Object.assign(new Error('permission denied'), {
        code: 'EACCES',
        path: sourceFile,
        dest: String(target),
      });
    });
    vi.spyOn(fs, 'access').mockRejectedValueOnce(
      Object.assign(new Error('permission denied'), { code: 'EACCES' }),
    );

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'source-permission',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      }),
    ).rejects.toMatchObject({ code: 'invalid_skill_folder', statusCode: 400 });
  });

  // 【補足】権限ビットが効く環境（root 実行や Windows でない）でのみ実行。実際に chmod 000 で
  // 読めないソースファイルを作り、400 invalid_skill_folder になることを検証する。
  it.skipIf(!arePermissionBitsEnforced())(
    'keeps an existing but unreadable source file on the invalid-input path',
    async () => {
      const workspace = await temporaryDirectory('qwen-skill-workspace-');
      const source = await temporaryDirectory('qwen-skill-source-');
      const sourceFile = path.join(source, 'SKILL.md');
      await fs.writeFile(sourceFile, skillMarkdown('unreadable-source'));
      await fs.chmod(sourceFile, 0o000);

      await expect(
        installWorkspaceSkill(workspace, {
          name: 'unreadable-source',
          scope: 'workspace',
          source: { type: 'folder', path: source },
        }),
      ).rejects.toMatchObject({
        code: 'invalid_skill_folder',
        statusCode: 400,
      });
    },
  );

  // 【補足】GitHub 経路でステージングファイルのオープン（fs.open）が権限エラーなら 500 になること。
  it.each(['EACCES', 'EPERM'])(
    'reports a staging open permission fault (%s) on the GitHub path',
    async (code) => {
      const workspace = await temporaryDirectory('qwen-skill-workspace-');
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValueOnce(githubSkillListing())
          .mockResolvedValueOnce(new Response('data', { status: 200 })),
      );
      vi.spyOn(fs, 'open').mockRejectedValueOnce(
        Object.assign(new Error('permission denied'), { code }),
      );

      await expect(
        installWorkspaceSkill(workspace, {
          name: 'open-permission',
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
    },
  );

  // 【補足】GitHub 経路で、path を持たない書き込みエラー（ENOSPC）でも 500 に分類し、
  // 受信中の本文ストリームをキャンセルし、痕跡を残さないことを検証する。
  it('reports a path-less staging write fault on the GitHub path', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(githubSkillListing())
        .mockResolvedValueOnce(new Response(body, { status: 200 })),
    );
    vi.spyOn(fs, 'open').mockResolvedValueOnce({
      write: async () => {
        throw Object.assign(new Error('no space left on device'), {
          code: 'ENOSPC',
        });
      },
      close: async () => undefined,
    } as unknown as Awaited<ReturnType<typeof fs.open>>);

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'pathless-fault',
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
    expect(cancelled).toBe(true);
    await expectNoPartialInstall(workspace, 'pathless-fault');
  });

  // 【補足】本文が空（null）の GitHub ファイルを writeFile で作る経路でも、書き込み失敗を 500 に分類すること。
  it('reports a path-less staging fault when writing an empty GitHub file', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(githubSkillListing())
        .mockResolvedValueOnce(new Response(null, { status: 200 })),
    );
    vi.spyOn(fs, 'writeFile').mockRejectedValueOnce(
      Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }),
    );

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'empty-fault',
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
    await expectNoPartialInstall(workspace, 'empty-fault');
  });

  // 【補足】ステージング配下のサブディレクトリ作成（2 回目の mkdir）が ENOSPC で失敗した場合も
  // 500 に分類し、痕跡を残さないこと（1 回目はステージングディレクトリ自体の作成）。
  it('reports a path-less staging fault when creating a staging subdirectory', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('mkdir-fault'),
    );
    const nativeMkdir = fs.mkdir.bind(fs);
    let stagingMkdirs = 0;
    vi.spyOn(fs, 'mkdir').mockImplementation(((
      ...args: Parameters<typeof fs.mkdir>
    ) => {
      if (
        String(args[0]).includes('.skills-mkdir-fault.installing-') &&
        ++stagingMkdirs === 2
      ) {
        return Promise.reject(
          Object.assign(new Error('no space left on device'), {
            code: 'ENOSPC',
          }),
        );
      }
      return nativeMkdir(...args);
    }) as typeof fs.mkdir);

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'mkdir-fault',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      }),
    ).rejects.toMatchObject({
      code: 'skill_staging_failed',
      statusCode: 500,
    });
    await expectNoPartialInstall(workspace, 'mkdir-fault');
  });

  // 【補足】ZIP 経路で、エントリ展開の pipeline が ENOSPC で失敗した場合も 500 に分類すること
  // （ファイル先頭の vi.mock('node:stream/promises') の failNextPipeline を使用）。
  it('reports a path-less staging write fault on the ZIP path', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    streamPromises.failNextPipeline = true;

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'zip-staging-fault',
        scope: 'workspace',
        source: {
          type: 'zip',
          contentBase64: await zip({
            'zip-staging-fault/SKILL.md': skillMarkdown('zip-staging-fault'),
          }),
        },
      }),
    ).rejects.toMatchObject({
      code: 'skill_staging_failed',
      statusCode: 500,
    });
    await expectNoPartialInstall(workspace, 'zip-staging-fault');
  });

  // 【補足】壊れた deflate データの ZIP エントリは、zlib のエラー（invalid block type）を 400
  // invalid_skill_package として報告し、処理が固まらず（wedge せず）痕跡も残さないことを検証する。
  it('reports an invalid ZIP entry stream without wedging the install', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'zip-invalid-deflate',
        scope: 'workspace',
        source: {
          type: 'zip',
          contentBase64: zipWithInvalidDeflate('SKILL.md'),
        },
      }),
    ).rejects.toMatchObject({
      code: 'invalid_skill_package',
      statusCode: 400,
      message: 'invalid block type',
    });
    await expectNoPartialInstall(workspace, 'zip-invalid-deflate');
  });

  // 【補足】ZIP 展開中にステージングディレクトリを読み取り専用（0o555）にして書き込みを失敗させ、
  // 500 skill_staging_failed になること、読み取り中のエントリストリームが destroy されること
  // （ストリームの漏れで処理が固まらないこと）、痕跡が残らないことを検証する。
  // finally で権限を戻すのは、後片付け（一時ディレクトリ削除）を可能にするため。
  it.skipIf(!arePermissionBitsEnforced())(
    'reports a ZIP staging write fault without wedging the install',
    async () => {
      const workspace = await temporaryDirectory('qwen-skill-workspace-');
      const nativeMkdir = fs.mkdir.bind(fs);
      const denied: string[] = [];
      const destroySpies: Array<MockInstance<(error?: Error) => Readable>> = [];
      const entryStreams: Readable[] = [];
      const nativeOpenReadStream = ZipFile.prototype.openReadStream;
      vi.spyOn(ZipFile.prototype, 'openReadStream').mockImplementation(
        function (
          this: ZipFile,
          entry: Entry,
          callback: (error: Error | null, stream: Readable) => void,
        ) {
          return nativeOpenReadStream.call(this, entry, (error, stream) => {
            if (stream) {
              entryStreams.push(stream);
              destroySpies.push(vi.spyOn(stream, 'destroy'));
            }
            callback(error, stream);
          });
        } as typeof ZipFile.prototype.openReadStream,
      );
      vi.spyOn(fs, 'mkdir').mockImplementation((async (
        ...args: Parameters<typeof fs.mkdir>
      ) => {
        const created = await nativeMkdir(...args);
        const match = /\.skills-zip-write-denied\.installing-[^/]+/.exec(
          String(args[0]),
        );
        if (match && denied.length === 0) {
          const artifact = match[0];
          const root = String(args[0]).slice(0, match.index + artifact.length);
          await fs.chmod(root, 0o555);
          denied.push(root);
        }
        return created;
      }) as typeof fs.mkdir);
      try {
        await expect(
          installWorkspaceSkill(workspace, {
            name: 'zip-write-denied',
            scope: 'workspace',
            source: {
              type: 'zip',
              contentBase64: await zip({
                'SKILL.md': skillMarkdown('zip-write-denied'),
                'notes.md': 'notes',
              }),
            },
          }),
        ).rejects.toMatchObject({
          code: 'skill_staging_failed',
          statusCode: 500,
        });
      } finally {
        for (const root of denied) {
          await fs.chmod(root, 0o700).catch(() => undefined);
        }
      }
      expect(destroySpies).toHaveLength(1);
      expect(destroySpies[0]).toHaveBeenCalled();
      expect(entryStreams[0].destroyed).toBe(true);
      await expectNoPartialInstall(workspace, 'zip-write-denied');
    },
  );

  // 【補足】同じパスがファイルとディレクトリの両方として現れる ZIP（順序はどちらでも）を
  // invalid_skill_package で拒否すること。[first] のような計算されたプロパティ名で動的にキーを作っている。
  it.each([
    ['a file after its directory', 'a/b.md', 'a'],
    ['a directory after its file', 'a', 'a/b.md'],
  ])('rejects a ZIP with %s', async (_label, first, second) => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const files: Record<string, string> = {
      'SKILL.md': skillMarkdown('zip-path-conflict'),
      [first]: 'content',
      [second]: 'content',
    };

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'zip-path-conflict',
        scope: 'workspace',
        source: { type: 'zip', contentBase64: await zip(files) },
      }),
    ).rejects.toMatchObject({
      code: 'invalid_skill_package',
      message: `Skill package has conflicting file and directory entries: ${second}`,
    });
    await expectNoPartialInstall(workspace, 'zip-path-conflict');
  });

  // 【補足】同じパスのエントリが 2 回現れる ZIP を拒否すること（後勝ちで黙って上書きしない）。
  it('rejects a ZIP that repeats one path', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'zip-duplicate',
        scope: 'workspace',
        source: {
          type: 'zip',
          contentBase64: await zipSized([
            { name: 'SKILL.md', content: skillMarkdown('zip-duplicate') },
            { name: 'notes.md', content: 'one' },
            { name: 'notes.md', content: 'two' },
          ]),
        },
      }),
    ).rejects.toMatchObject({
      code: 'invalid_skill_package',
      message: 'Duplicate skill file path: notes.md',
    });
    await expectNoPartialInstall(workspace, 'zip-duplicate');
  });

  // 【補足】ファイル本文の fetch 完了直後に世代が閉じた場合、本文を読まずにストリームを
  // キャンセルして WorkspaceGenerationClosedError で中断することを検証する（接続・リソースの解放）。
  it('cancels a GitHub file body when the generation closes before the read', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    let cancelled = false;
    let closed = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode(skillMarkdown('closed')));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(githubSkillListing())
        .mockImplementationOnce(async () => {
          closed = true;
          return new Response(body, { status: 200 });
        }),
    );
    const assertGenerationOpen = () => {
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
          name: 'closed-skill',
          scope: 'workspace',
          source: {
            type: 'github',
            url: 'https://github.com/owner/repo/blob/main/SKILL.md',
          },
        },
        undefined,
        assertGenerationOpen,
      ),
    ).rejects.toMatchObject({ name: 'WorkspaceGenerationClosedError' });
    expect(cancelled).toBe(true);
  });

  // 【補足】ステージングファイルのオープンが EMFILE（ファイルディスクリプタ枯渇）で失敗した場合、
  // 500 に分類し、受信待ちの本文ストリームをキャンセルし、痕跡を残さないことを検証する。
  it('cancels a GitHub file body when the staging file cannot be opened', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(8));
      },
      cancel() {
        cancelled = true;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(githubSkillListing())
        .mockResolvedValueOnce(new Response(body, { status: 200 })),
    );
    vi.spyOn(fs, 'open').mockRejectedValueOnce(
      Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
    );

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'open-fault',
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
    expect(cancelled).toBe(true);
    await expectNoPartialInstall(workspace, 'open-fault');
  });

  // 【補足】ZIP 内の 1 ファイルが旧上限 2MiB を超えていてもインストールできること（上限緩和の回帰テスト）。
  it('installs a ZIP entry larger than the previous 2 MiB file cap', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const asset = 'x'.repeat(2 * 1024 * 1024 + 1);

    const result = await installWorkspaceSkill(workspace, {
      name: 'large-skill',
      scope: 'workspace',
      source: {
        type: 'zip',
        contentBase64: await zip({
          'large-skill/SKILL.md': skillMarkdown('large-skill'),
          'large-skill/asset.txt': asset,
        }),
      },
    });

    await expect(
      fs.stat(path.join(path.dirname(result.installedPath!), 'asset.txt')),
    ).resolves.toMatchObject({ size: asset.length });
  });

  // 【補足】ZIP の展開後合計が旧上限 6MiB を超えていても（現在の 64MiB 以内なら）インストールできること。
  it('installs a ZIP whose expanded content exceeds the previous 6 MiB cap', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const largeFile = 'x'.repeat(1_600_000);

    const result = await installWorkspaceSkill(workspace, {
      name: 'large-total-skill',
      scope: 'workspace',
      source: {
        type: 'zip',
        contentBase64: await zip({
          'large-total-skill/SKILL.md': skillMarkdown('large-total-skill'),
          'large-total-skill/one.txt': largeFile,
          'large-total-skill/two.txt': largeFile,
          'large-total-skill/three.txt': largeFile,
          'large-total-skill/four.txt': largeFile,
        }),
      },
    });

    await expect(
      fs.stat(path.join(path.dirname(result.installedPath!), 'four.txt')),
    ).resolves.toMatchObject({ size: largeFile.length });
  });

  // 【補足】置き換え用のソースが検証（スキル名の一致）で失敗した場合、既存のスキルはそのまま残ること。
  it('keeps the existing Skill when replacement validation fails', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    const invalidSource = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('stable-skill'),
    );
    await fs.writeFile(
      path.join(invalidSource, 'SKILL.md'),
      skillMarkdown('different-name'),
    );
    const validRequest = {
      name: 'stable-skill',
      scope: 'workspace' as const,
      source: { type: 'folder' as const, path: source },
    };
    const installed = await installWorkspaceSkill(workspace, validRequest);

    await expect(
      installWorkspaceSkill(workspace, {
        ...validRequest,
        source: { type: 'folder', path: invalidSource },
      }),
    ).rejects.toThrow('does not match requested name');
    await expect(
      fs.readFile(installed.installedPath!, 'utf8'),
    ).resolves.toContain('name: stable-skill');
  });

  // 【補足】過去に作られた成果物形の名前（foo.backup-1-2）のスキルも、削除だけはできること
  // （新規作成は拒否するが、既存のものを消せないと利用者が困るため）。
  it('deletes legacy install-artifact-shaped Skill directories', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const name = 'foo.backup-1-2';
    const skillDir = path.join(workspace, '.qwen', 'skills', name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(skillFile, skillMarkdown(name));

    await expect(
      deleteWorkspaceSkill(workspace, 'workspace', name, skillFile),
    ).resolves.toEqual({
      skillName: name,
      scope: 'workspace',
      deleted: true,
    });
    await expect(fs.stat(skillDir)).rejects.toThrow();
  });

  // 【補足】置き換えのコミット後にバックアップ削除（fs.rm）が失敗しても、置き換え自体は成功扱いとし、
  // 新しい内容が有効になることを検証する（後片付けの失敗でコミットを取り消さない）。
  it('keeps a committed replacement when backup cleanup fails', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    const replacement = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('stable-skill'),
    );
    await fs.writeFile(
      path.join(replacement, 'SKILL.md'),
      `${skillMarkdown('stable-skill')}Replacement instructions.`,
    );
    const request = {
      name: 'stable-skill',
      scope: 'workspace' as const,
      source: { type: 'folder' as const, path: source },
    };
    await installWorkspaceSkill(workspace, request);
    vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('cleanup failed'));

    const result = await installWorkspaceSkill(workspace, {
      ...request,
      source: { type: 'folder', path: replacement },
    });

    await expect(fs.readFile(result.installedPath!, 'utf8')).resolves.toContain(
      'Replacement instructions.',
    );
    await expect(
      fs.readdir(path.join(workspace, '.qwen', 'skills')),
    ).resolves.toEqual(['stable-skill']);
  });

  // 【補足】失敗時のステージング削除も失敗した場合、後片付けのエラーで上書きせず、
  // 本来のインストールエラー（名前不一致）を報告することを検証する。
  it('preserves the install error when staging cleanup fails', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('different-name'),
    );
    vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('cleanup failed'));

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'expected-name',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      }),
    ).rejects.toThrow('does not match requested name');
    await expect(
      fs.readdir(path.join(workspace, '.qwen', 'skills')),
    ).resolves.toEqual([]);
  });

  // 【補足】インストール前の残骸掃除の対象範囲を検証する。
  // - 所有者の pid を持たない（＝生存していない）ステージング（.installing-sdk0Bp）は削除する
  // - バックアップ（.backup-…）は復旧用データの可能性があるので、形式を問わず残す
  // - 想定外の名前（.backup-my_data.txt）も利用者のデータかもしれないので残す
  it('removes abandoned staging but preserves recovery backups before installing', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    const baseDir = path.join(workspace, '.qwen', 'skills');
    const legacyBackup = path.join(baseDir, '.stable-skill.backup-legacy');
    const staleBackup = path.join(
      path.dirname(baseDir),
      '.skills-stable-skill.backup-stale',
    );
    const datedBackup = path.join(
      baseDir,
      '.stable-skill.backup-1792788267646',
    );
    const randomStaging = path.join(
      path.dirname(baseDir),
      '.skills-stable-skill.installing-sdk0Bp',
    );
    const foreignBackup = path.join(
      path.dirname(baseDir),
      '.skills-stable-skill.backup-my_data.txt',
    );
    await fs.mkdir(legacyBackup, { recursive: true });
    await fs.mkdir(staleBackup, { recursive: true });
    await fs.mkdir(datedBackup, { recursive: true });
    await fs.mkdir(randomStaging, { recursive: true });
    await fs.mkdir(foreignBackup, { recursive: true });
    await fs.writeFile(
      path.join(legacyBackup, 'SKILL.md'),
      skillMarkdown('stable-skill'),
    );
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('stable-skill'),
    );

    await installWorkspaceSkill(workspace, {
      name: 'stable-skill',
      scope: 'workspace',
      source: { type: 'folder', path: source },
    });

    await expect(fs.access(legacyBackup)).resolves.toBeUndefined();
    await expect(fs.access(staleBackup)).resolves.toBeUndefined();
    await expect(fs.access(datedBackup)).resolves.toBeUndefined();
    await expect(fs.access(randomStaging)).rejects.toThrow();
    await expect(fs.access(foreignBackup)).resolves.toBeUndefined();
  });

  // 【補足】ステージングを本番位置へ rename（コミット）する段階で失敗した場合、
  // バックアップから既存スキルを復元し、置き換え内容が反映されていないことを検証する。
  it('restores the existing Skill when committing a replacement fails', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    const replacement = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('stable-skill'),
    );
    await fs.writeFile(
      path.join(replacement, 'SKILL.md'),
      `${skillMarkdown('stable-skill')}Replacement instructions.`,
    );
    const request = {
      name: 'stable-skill',
      scope: 'workspace' as const,
      source: { type: 'folder' as const, path: source },
    };
    const installed = await installWorkspaceSkill(workspace, request);
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(
      async (sourcePath, targetPath) => {
        if (String(sourcePath).includes('.installing-')) {
          throw new Error('commit failed');
        }
        await rename(sourcePath, targetPath);
      },
    );

    await expect(
      installWorkspaceSkill(workspace, {
        ...request,
        source: { type: 'folder', path: replacement },
      }),
    ).rejects.toThrow('commit failed');
    await expect(
      fs.readFile(installed.installedPath!, 'utf8'),
    ).resolves.not.toContain('Replacement instructions.');
  });

  // 【補足】コミット（rename）成功直後に世代が閉じた場合も、置き換えを巻き戻して既存スキルに戻すこと。
  it('rolls back a replacement when the generation closes at commit', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    const replacement = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('stable-skill'),
    );
    await fs.writeFile(
      path.join(replacement, 'SKILL.md'),
      `${skillMarkdown('stable-skill')}Replacement instructions.`,
    );
    const installed = await installWorkspaceSkill(workspace, {
      name: 'stable-skill',
      scope: 'workspace',
      source: { type: 'folder', path: source },
    });
    let generationClosed = false;
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(
      async (sourcePath, targetPath) => {
        await rename(sourcePath, targetPath);
        if (String(sourcePath).includes('.installing-')) {
          generationClosed = true;
        }
      },
    );

    await expect(
      installWorkspaceSkill(
        workspace,
        {
          name: 'stable-skill',
          scope: 'workspace',
          source: { type: 'folder', path: replacement },
        },
        undefined,
        () => {
          if (generationClosed) throw new Error('generation closed');
        },
      ),
    ).rejects.toThrow('generation closed');
    await expect(
      fs.readFile(installed.installedPath!, 'utf8'),
    ).resolves.not.toContain('Replacement instructions.');
  });

  // 【補足】MAX_ZIP_ARCHIVE_BYTES の算出根拠を検証する。最大長のスキル名（256 文字）を含む JSON の
  // 外枠が 330 バイトで、base64 化（3 バイト → 4 文字）した最大 ZIP がちょうど 10MiB の
  // JSON ボディ上限に収まり、1 バイト増やすと超えることを確認する。
  it('fits the largest ZIP archive in the 10 MiB JSON body', () => {
    const jsonLimit = 10 * 1024 * 1024;
    const envelope = JSON.stringify({
      name: 'n'.repeat(256),
      scope: 'workspace',
      source: { type: 'zip', contentBase64: '' },
    });
    const envelopeBytes = Buffer.byteLength(envelope);
    expect(envelopeBytes).toBe(330);
    expect(MAX_ZIP_ARCHIVE_BYTES).toBe(
      3 * Math.floor((jsonLimit - envelopeBytes) / 4),
    );
    const base64Length = (bytes: number) => 4 * Math.ceil(bytes / 3);
    expect(
      envelopeBytes + base64Length(MAX_ZIP_ARCHIVE_BYTES),
    ).toBeLessThanOrEqual(jsonLimit);
    expect(
      envelopeBytes + base64Length(MAX_ZIP_ARCHIVE_BYTES + 1),
    ).toBeGreaterThan(jsonLimit);
  });

  // 【補足】ZIP 本体が転送上限を 1 バイト超えた場合、413 で拒否し痕跡を残さないこと。
  it('rejects a ZIP archive one byte over the transport ceiling', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'archive-skill',
        scope: 'workspace',
        source: {
          type: 'zip',
          contentBase64: Buffer.alloc(MAX_ZIP_ARCHIVE_BYTES + 1).toString(
            'base64',
          ),
        },
      }),
    ).rejects.toMatchObject({
      code: 'skill_package_too_large',
      message: 'Skill ZIP exceeds the allowed archive size',
      statusCode: 413,
    });
    await expectNoPartialInstall(workspace, 'archive-skill');
  });

  // 【補足】転送上限ちょうどの大きさは、サイズ検査を通過して展開処理まで進むこと（中身はゼロ埋めで
  // ZIP として不正なので invalid_skill_package になる）を検証する。つまりサイズ上限は「以下なら許可」。
  it('accepts a ZIP archive at the transport ceiling before unzipping', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'archive-skill',
        scope: 'workspace',
        source: {
          type: 'zip',
          contentBase64: Buffer.alloc(MAX_ZIP_ARCHIVE_BYTES).toString('base64'),
        },
      }),
    ).rejects.toMatchObject({ code: 'invalid_skill_package' });
    await expectNoPartialInstall(workspace, 'archive-skill');
  });

  // 【補足】展開後に 1 ファイル上限（32MiB）を 1 バイト超える ZIP エントリ（圧縮で小さく見せた
  // ZIP 爆弾）を 413 で拒否し、痕跡を残さないこと。
  it('rejects a ZIP entry one byte over the per-file cap', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'bomb-skill',
        scope: 'workspace',
        source: {
          type: 'zip',
          contentBase64: await zipSized([
            {
              name: 'bomb-skill/SKILL.md',
              content: skillMarkdown('bomb-skill'),
            },
            { name: 'bomb-skill/asset.bin', bytes: MAX_FILE_BYTES + 1 },
          ]),
        },
      }),
    ).rejects.toMatchObject({
      code: 'skill_package_too_large',
      message: 'Skill ZIP entry exceeds the allowed size',
      statusCode: 413,
    });
    await expectNoPartialInstall(workspace, 'bomb-skill');
  });

  // 【補足】各ファイルは上限内だが、展開後の合計がパッケージ上限（64MiB）を 1 バイト超える ZIP を
  // 413 で拒否すること。
  it('rejects a ZIP that expands past the package cap', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const skill = skillMarkdown('bomb-skill');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'bomb-skill',
        scope: 'workspace',
        source: {
          type: 'zip',
          contentBase64: await zipSized([
            { name: 'bomb-skill/SKILL.md', content: skill },
            { name: 'bomb-skill/one.bin', bytes: MAX_FILE_BYTES },
            {
              name: 'bomb-skill/two.bin',
              bytes:
                MAX_PACKAGE_BYTES +
                1 -
                MAX_FILE_BYTES -
                Buffer.byteLength(skill),
            },
          ]),
        },
      }),
    ).rejects.toMatchObject({
      code: 'skill_package_too_large',
      message: 'Skill ZIP expands beyond the allowed size',
      statusCode: 413,
    });
    await expectNoPartialInstall(workspace, 'bomb-skill');
  });

  // 【補足】フォルダ内の 1 ファイルが旧上限 2MiB を超えていてもインストールできること。
  it('installs a folder file above the previous 2 MiB cap', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    const asset = Buffer.alloc(2 * 1024 * 1024 + 1, 0x78);
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('folder-skill'),
    );
    await fs.writeFile(path.join(source, 'asset.bin'), asset);

    const result = await installWorkspaceSkill(workspace, {
      name: 'folder-skill',
      scope: 'workspace',
      source: { type: 'folder', path: source },
    });

    await expect(
      fs.stat(path.join(path.dirname(result.installedPath!), 'asset.bin')),
    ).resolves.toMatchObject({ size: asset.length });
  });

  // 【補足】1 ファイル上限ちょうど（32MiB、スパースファイル）のファイルはインストールできること（境界値）。
  it('installs a folder file at the per-file cap', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('cap-skill'),
    );
    await createSparseFile(path.join(source, 'asset.bin'), MAX_FILE_BYTES);

    const result = await installWorkspaceSkill(workspace, {
      name: 'cap-skill',
      scope: 'workspace',
      source: { type: 'folder', path: source },
    });

    await expect(
      fs.stat(path.join(path.dirname(result.installedPath!), 'asset.bin')),
    ).resolves.toMatchObject({ size: MAX_FILE_BYTES });
  });

  // 【補足】1 ファイル上限を 1 バイト超えるファイルは、ファイル名付きのメッセージで 413 になること。
  it('rejects a sparse folder file one byte over the per-file cap', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('cap-skill'),
    );
    await createSparseFile(path.join(source, 'asset.bin'), MAX_FILE_BYTES + 1);

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'cap-skill',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      }),
    ).rejects.toMatchObject({
      code: 'skill_package_too_large',
      message: 'Skill file is too large: asset.bin',
      statusCode: 413,
    });
    await expectNoPartialInstall(workspace, 'cap-skill');
  });

  // 【補足】合計がパッケージ上限を 1 バイト超えるフォルダは 413 で拒否されること。
  it('rejects sparse folder files one byte over the package cap', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    const skill = skillMarkdown('budget-skill');
    const skillBytes = Buffer.byteLength(skill);
    await fs.writeFile(path.join(source, 'SKILL.md'), skill);
    await createSparseFile(path.join(source, 'one.bin'), MAX_FILE_BYTES);
    await createSparseFile(
      path.join(source, 'two.bin'),
      MAX_PACKAGE_BYTES + 1 - MAX_FILE_BYTES - skillBytes,
    );

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'budget-skill',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      }),
    ).rejects.toMatchObject({
      code: 'skill_package_too_large',
      message: 'Skill package exceeds the allowed size',
      statusCode: 413,
    });
    await expectNoPartialInstall(workspace, 'budget-skill');
  });

  // 【補足】128 を超えるファイル数（SKILL.md + 128 = 129）もインストールできること【推測】旧上限 128 件の回帰テスト。
  it('installs 129 folder files', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(source, 'SKILL.md'),
      skillMarkdown('many-skill'),
    );
    for (let index = 0; index < 128; index += 1) {
      await fs.writeFile(path.join(source, `file-${index}.txt`), 'x');
    }

    const result = await installWorkspaceSkill(workspace, {
      name: 'many-skill',
      scope: 'workspace',
      source: { type: 'folder', path: source },
    });

    const installed = await fs.readdir(path.dirname(result.installedPath!));
    expect(installed).toHaveLength(129);
  });

  // 【補足】フォルダのファイル数上限（SKILL.md を含め 2000 件）ちょうどは成功し、2001 件で
  // 400 skill_too_many_files になること（境界値）。
  it('installs a folder of 2000 files and rejects 2001', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const accepted = await temporaryDirectory('qwen-skill-source-');
    const rejected = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(
      path.join(accepted, 'SKILL.md'),
      skillMarkdown('count-skill'),
    );
    await fs.writeFile(
      path.join(rejected, 'SKILL.md'),
      skillMarkdown('count-skill'),
    );
    for (let index = 0; index < MAX_FILES - 1; index += 1) {
      await fs.writeFile(path.join(accepted, `file-${index}.txt`), 'x');
      await fs.writeFile(path.join(rejected, `file-${index}.txt`), 'x');
    }
    await fs.writeFile(path.join(rejected, 'overflow.txt'), 'x');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'count-skill',
        scope: 'workspace',
        source: { type: 'folder', path: accepted },
      }),
    ).resolves.toMatchObject({ skillName: 'count-skill' });

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'count-skill',
        scope: 'workspace',
        source: { type: 'folder', path: rejected },
      }),
    ).rejects.toMatchObject({
      code: 'skill_too_many_files',
      message: 'Skill package has too many files (max 2000)',
      statusCode: 400,
    });
  });

  // 【補足】ZIP でも 2000 件ちょうどは成功し、macOS メタデータ（__MACOSX / .DS_Store / ._ で始まる
  // AppleDouble）は件数に数えず展開もしないこと、2001 件では拒否され、既存インストールが残り、
  // 作業用ディレクトリの痕跡も残らないことを検証する。
  it('rejects a ZIP with 2001 files and ignores platform metadata', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const accepted: Record<string, string> = {
      'count-skill/SKILL.md': skillMarkdown('count-skill'),
      '__MACOSX/count-skill/._SKILL.md': 'junk',
      'count-skill/.DS_Store': 'junk',
      'count-skill/._notes': 'junk',
    };
    for (let index = 0; index < MAX_FILES - 1; index += 1) {
      accepted[`count-skill/file-${index}.txt`] = 'x';
    }

    const result = await installWorkspaceSkill(workspace, {
      name: 'count-skill',
      scope: 'workspace',
      source: { type: 'zip', contentBase64: await zip(accepted) },
    });
    const installed = await fs.readdir(path.dirname(result.installedPath!));
    expect(installed).toHaveLength(MAX_FILES);
    expect(installed).not.toContain('.DS_Store');
    expect(installed).not.toContain('__MACOSX');
    expect(installed).not.toContain('._notes');

    accepted['count-skill/overflow.txt'] = 'x';
    await expect(
      installWorkspaceSkill(workspace, {
        name: 'count-skill',
        scope: 'workspace',
        source: { type: 'zip', contentBase64: await zip(accepted) },
      }),
    ).rejects.toMatchObject({
      code: 'skill_too_many_files',
      message: 'Skill ZIP contains too many files (max 2000)',
      statusCode: 400,
    });
    await expect(fs.access(result.installedPath!)).resolves.toBeUndefined();
    const entries = await fs.readdir(path.join(workspace, '.qwen'));
    expect(
      entries.filter(
        (entry) => entry.includes('.installing-') || entry.includes('.backup-'),
      ),
    ).toEqual([]);
  });

  // 【補足】空のフォルダはファイル数不正として invalid_skill_package で拒否されること。
  it('rejects an empty folder', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'empty-skill',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      }),
    ).rejects.toMatchObject({
      code: 'invalid_skill_package',
      message: 'Skill package has an invalid file count',
    });
    await expectNoPartialInstall(workspace, 'empty-skill');
  });

  // 【補足】ルートにファイルしかなく SKILL.md が無い場合は skill_manifest_missing（400）になること。
  it('rejects a file-only root as a missing manifest', async () => {
    const workspace = await temporaryDirectory('qwen-skill-workspace-');
    const source = await temporaryDirectory('qwen-skill-source-');
    await fs.writeFile(path.join(source, 'README.md'), 'readme');

    await expect(
      installWorkspaceSkill(workspace, {
        name: 'file-root-skill',
        scope: 'workspace',
        source: { type: 'folder', path: source },
      }),
    ).rejects.toMatchObject({
      code: 'skill_manifest_missing',
      message: 'Skill package must contain a root SKILL.md',
      statusCode: 400,
    });
    await expectNoPartialInstall(workspace, 'file-root-skill');
  });
});
