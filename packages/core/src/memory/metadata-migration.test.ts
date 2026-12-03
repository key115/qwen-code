/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: metadata-migration.ts（旧形式メモリファイルへの構造化メタデータ補完）の単体テスト。
// 検証の主な観点:
// - 候補選択（scanMemoryMetadataMigrationCandidates）: 構造化契約を満たさないファイルだけを選ぶ。
//   壊れた frontmatter（YAML 不正、タブインデント等）は「修復不能（terminally malformed）」として触らない。
// - 準備完了判定（scanMemoryMetadataCorpusStatus）: project / user / team の全層で旧形式が 0 件か。
//   packages/core/src/config/config.ts が構造化リコールへ切り替えてよいかの判断に使う。
// - コミット（commitMigratedMemoryMetadata）: 本文バイト・未知フィールド・YAML コメント/アンカー・CRLF を保ったまま
//   frontmatter に差し込み、走査後の変更・削除・改名は CAS（Compare-And-Swap）競合として拒否する。
// - 実行（runMemoryMetadataMigration）: 1 回 10 ファイル / 本文予算の上限、検証失敗時の 1 回だけの再生成、
//   キーワード語彙（vocabulary）の更新、中断時のインデックス再構築、トークン使用量の集計。
// LLM 呼び出し（runForkedAgent）はモック化し、多くのテストは generateMetadata 引数で生成結果を直接注入する。
import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import {
  commitMigratedMemoryMetadata,
  runMemoryMetadataMigration,
  scanMemoryMetadataCorpusStatus,
  scanMemoryMetadataMigrationCandidates,
  type GeneratedMemoryMetadata,
  type MemoryMetadataMigrationCandidate,
} from './metadata-migration.js';
import {
  AUTO_MEMORY_PINNED_DIRNAME,
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from './paths.js';
import { ensureAutoMemoryScaffold } from './store.js';
import { runForkedAgent } from '../agents/forkedAgent.js';
import { parseAutoMemoryTopicDocument } from './structured-scan.js';

// 【補足】フォークしたサブエージェント（runForkedAgent）を偽物にし、実際の LLM 呼び出しを防ぐ。
// generateMetadata を注入しないテストでは、mockImplementationOnce で返すエージェント結果を決める。
vi.mock('../agents/forkedAgent.js', () => ({ runForkedAgent: vi.fn() }));

// 【補足】vi.hoisted は vi.mock のファクトリ（巻き上げられて import より先に実行される）からも参照できるよう、
// 変数の初期化も巻き上げる仕組み。debugLogger の出力（warn 等）をテストで検証するために使う。
const debugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../utils/debugLogger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debugLogger.js')>()),
  createDebugLogger: () => debugLogger,
}));

// 【補足】node:fs/promises を「実物のコピー」で置き換える。ESM の名前空間オブジェクトは書き換え不可なので、
// そのままでは vi.spyOn(fs, 'readdir') などができない。スプレッドで通常オブジェクトにして spy 可能にしている。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual };
});

// 【補足】旧形式（legacy）のトピック内容を作るヘルパー。type はあるが name / description / category /
// keywords / usage_scenarios が無く、未知フィールド custom_field（入れ子）を含む。移行後にも保持されるべき値。
function legacyContent(body = 'BODY\nWITH TRAILING NEWLINE\n'): string {
  return [
    '---',
    'type: project',
    'title: Legacy title',
    'custom_field:',
    '  nested: preserved',
    '---',
    body,
  ].join('\n');
}

// 【補足】エージェントが返す「正しい」メタデータ（GeneratedMemoryMetadata）を作るヘルパー。
// relativePath / sourceHash は候補からエコーバックし、keyword で語彙テスト用のキーワードを差し替えられる。
function metadata(
  candidate: MemoryMetadataMigrationCandidate,
  keyword = 'memory migration',
): GeneratedMemoryMetadata {
  return {
    relativePath: candidate.relativePath,
    sourceHash: candidate.sourceHash,
    name: 'Migrated memory',
    description: 'Complete migrated metadata',
    type: 'project',
    category: 'project_introduction',
    keywords: [keyword, 'frontmatter migration'],
    usage_scenarios: ['Migrating legacy memories'],
  };
}

describe('memory metadata migration', () => {
  let tempDir: string;
  let projectRoot: string;
  let memoryRoot: string;

  // 【補足】ローカルモード（QWEN_CODE_MEMORY_LOCAL=1）でプロジェクトメモリを `<project>/.qwen/memory` に置き、
  // ユーザー層のベースは一時ディレクトリの global に向ける。clearAutoMemoryRootCache() でパスキャッシュを消す。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memory-migration-'));
    projectRoot = path.join(tempDir, 'project');
    process.env['QWEN_CODE_MEMORY_LOCAL'] = '1';
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.join(tempDir, 'global');
    clearAutoMemoryRootCache();
    await ensureAutoMemoryScaffold(projectRoot);
    memoryRoot = getAutoMemoryRoot(projectRoot);
  });

  afterEach(async () => {
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    clearAutoMemoryRootCache();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】メモリルート配下の相対パスにファイルを書き込み、絶対パスを返すヘルパー。
  async function write(relativePath: string, content: string): Promise<string> {
    const filePath = path.join(memoryRoot, relativePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, 'utf-8');
    return filePath;
  }

  // 【補足】全必須フィールドが揃った構造化ファイルは候補にならず、旧形式ファイルだけが選ばれることを確認する。
  it('selects only files missing the strict structured contract', async () => {
    await write('project/legacy.md', legacyContent());
    await write(
      'project/structured.md',
      [
        '---',
        'name: Structured',
        'description: Complete metadata',
        'type: project',
        'category: project_introduction',
        'keywords:',
        '  - memory migration',
        '  - structured memory',
        'usage_scenarios:',
        '  - Testing migration',
        '---',
        'Body.',
      ].join('\n'),
    );

    const candidates = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );

    expect(candidates.map((candidate) => candidate.relativePath)).toEqual([
      'project/legacy.md',
    ]);
  });

  // 【補足】名前が .md で終わるディレクトリをファイルと誤認して読もうとしないことを確認する。
  it('ignores directories whose names end in .md', async () => {
    await fs.mkdir(path.join(memoryRoot, 'project', 'fake.md'), {
      recursive: true,
    });

    await expect(
      scanMemoryMetadataMigrationCandidates(memoryRoot, 'project'),
    ).resolves.toEqual([]);
  });

  // 【補足】閉じ `---` が無い壊れた frontmatter は候補にせず、内容も変更しないことを確認する。
  it('does not rewrite malformed frontmatter boundaries', async () => {
    const original = '---\ntype: project\nUnclosed body';
    const filePath = await write('project/broken.md', original);

    await expect(
      scanMemoryMetadataMigrationCandidates(memoryRoot, 'project'),
    ).resolves.toEqual([]);
    await expect(fs.readFile(filePath, 'utf-8')).resolves.toBe(original);
  });

  // 【補足】修復不能なファイルが 1 つあるだけで、コーパス全体が永遠に「旧形式あり（not ready）」と
  // 判定され続けないことを確認する。移行できないファイルを旧形式として数えると構造化モードに切り替われない。
  it('does not let a frontmatter-malformed file pin the corpus to legacy', async () => {
    await write(
      'project/structured.md',
      [
        '---',
        'name: Structured',
        'description: Complete metadata',
        'type: project',
        'category: project_introduction',
        'keywords:',
        '  - memory migration',
        '  - structured memory',
        'usage_scenarios:',
        '  - Testing migration',
        '---',
        'Body.',
      ].join('\n'),
    );
    await write('project/broken.md', '---\ntype: project\nUnclosed body');

    const status = await scanMemoryMetadataCorpusStatus({
      projectRoot,
      teamMemoryEnabled: false,
      trustedProject: true,
    });

    expect(status.ready).toBe(true);
    expect(status.legacyFiles).toBe(0);
  });

  it('reports not-ready when a memory subdirectory is unreadable', async () => {
    // The corpus holds only a fully-structured document, so it is 'ready'
    // today; the unreadable subdirectory can hide legacy files, and ready
    // must flip false or the one-way legacy -> structured switch commits
    // with part of the corpus permanently unscanned.
    //
    // 日本語
    // コーパスには完全に構造化されたドキュメントしか無いので、現時点では 'ready' になる。しかし読み取れない
    // サブディレクトリには旧形式ファイルが隠れている可能性があるため、ready は false にならなければならない。
    // そうしないと「旧形式 → 構造化」への一方向の切り替えが、コーパスの一部を永久に未走査のまま確定してしまう。
    // 【補足】vi.spyOn(fs, 'readdir') で特定ディレクトリだけ EACCES を投げさせ、権限エラーを再現している。
    await write(
      'project/structured.md',
      [
        '---',
        'name: Structured',
        'description: Complete metadata',
        'type: project',
        'category: project_introduction',
        'keywords:',
        '  - memory migration',
        '  - structured memory',
        'usage_scenarios:',
        '  - Testing migration',
        '---',
        'Body.',
      ].join('\n'),
    );
    const locked = path.join(memoryRoot, 'reference');
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(path.join(locked, 'hidden.md'), legacyContent());
    const readdir = fs.readdir.bind(fs);
    const readDirectory = vi
      .spyOn(fs, 'readdir')
      .mockImplementation(async (...args) => {
        if (String(args[0]) === locked) {
          throw Object.assign(new Error('Permission denied'), {
            code: 'EACCES',
          });
        }
        return readdir(...args);
      });
    try {
      const status = await scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      });

      expect(status.ready).toBe(false);
    } finally {
      readDirectory.mockRestore();
    }
  });

  // 【補足】ユーザー層のピン留め（pinned）ディレクトリ内のファイルは保護対象なので、旧形式でも
  // 移行対象にもならず（エージェント呼び出し 0 回）、準備完了判定にも数えず、内容も変えないことを確認する。
  it('excludes protected pinned files from migration and readiness', async () => {
    const userRoot = getUserAutoMemoryRoot();
    const pinnedFile = path.join(
      userRoot,
      AUTO_MEMORY_PINNED_DIRNAME,
      'keep.md',
    );
    const original = legacyContent('Pinned body');
    await fs.mkdir(path.dirname(pinnedFile), { recursive: true });
    await fs.writeFile(pinnedFile, original, 'utf-8');
    const generateMetadata = vi.fn();

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: userRoot,
      scope: 'user',
      generateMetadata,
    });
    const status = await scanMemoryMetadataCorpusStatus({
      projectRoot,
      teamMemoryEnabled: false,
      trustedProject: true,
    });

    expect(result).toMatchObject({
      legacyFiles: 0,
      attempted: 0,
      committed: 0,
    });
    expect(generateMetadata).not.toHaveBeenCalled();
    expect(status.ready).toBe(true);
    await expect(fs.readFile(pinnedFile, 'utf-8')).resolves.toBe(original);
  });

  // 【補足】不正な YAML / オブジェクトでない YAML（配列）の frontmatter をパラメータ化して検証する。
  // いずれもエージェントを呼ばず、バイト単位で無変更、かつ準備完了判定を妨げないこと。
  it.each([
    ['invalid YAML', '---\nname: [broken\n---\nBody'],
    ['non-object YAML', '---\n- item\n---\nBody'],
  ])(
    'leaves %s byte-identical instead of wrapping it into a new head',
    async (_, original) => {
      // Unspliceable frontmatter is terminally malformed: the migration must
      // not "repair" it by prepending a new head, which would bury the
      // original frontmatter in the body and drop its fields from metadata.
      //
      // 日本語
      // 差し込み（splice）できない frontmatter は修復不能な不正形式として扱う。移行処理は新しいヘッダーを
      // 先頭に付け足して「修復」してはならない。そうすると元の frontmatter が本文に埋もれ、
      // そのフィールドがメタデータから失われてしまう。
      const filePath = await write('project/broken.md', original);
      const generateMetadata = vi.fn(
        async (_config: Config, candidate: MemoryMetadataMigrationCandidate) =>
          metadata(candidate),
      );

      const result = await runMemoryMetadataMigration({
        config: {} as Config,
        projectRoot,
        root: memoryRoot,
        scope: 'project',
        generateMetadata,
      });

      expect(result).toMatchObject({
        legacyFiles: 0,
        remainingLegacyFiles: 0,
        attempted: 0,
        committed: 0,
      });
      expect(generateMetadata).not.toHaveBeenCalled();
      await expect(fs.readFile(filePath, 'utf-8')).resolves.toBe(original);
      await expect(
        scanMemoryMetadataCorpusStatus({
          projectRoot,
          teamMemoryEnabled: false,
          trustedProject: true,
        }),
      ).resolves.toMatchObject({ ready: true, legacyFiles: 0 });
    },
  );

  // 【補足】準備完了には、見えている全層（project・user・有効な team）のファイルがすべて構造化済みである
  // 必要があることを確認する。各層に旧形式が 1 件ずつあれば legacyByScope にそれぞれ 1 と集計される。
  it('requires every visible project, user, and enabled team file to be structured', async () => {
    const localProjectRoot = path.join(projectRoot, '.qwen', 'memory');
    const userRoot = path.join(tempDir, 'global', 'memories');
    const teamRoot = path.join(projectRoot, '.qwen', 'team-memory');
    await write(
      'project/structured.md',
      [
        '---',
        'name: Structured',
        'description: Complete metadata',
        'type: project',
        'category: project_introduction',
        'keywords:',
        '  - memory migration',
        '  - structured memory',
        'usage_scenarios:',
        '  - Testing migration',
        '---',
        'Body.',
      ].join('\n'),
    );
    await fs.mkdir(localProjectRoot, { recursive: true });
    await fs.writeFile(
      path.join(localProjectRoot, 'legacy.md'),
      legacyContent(),
      'utf-8',
    );
    await fs.mkdir(userRoot, { recursive: true });
    await fs.writeFile(
      path.join(userRoot, 'legacy.md'),
      legacyContent(),
      'utf-8',
    );
    await fs.mkdir(teamRoot, { recursive: true });
    await fs.writeFile(
      path.join(teamRoot, 'legacy.md'),
      legacyContent(),
      'utf-8',
    );

    const status = await scanMemoryMetadataCorpusStatus({
      projectRoot,
      teamMemoryEnabled: true,
      trustedProject: true,
    });

    expect(status).toMatchObject({
      ready: false,
      files: 4,
      legacyFiles: 3,
      legacyByScope: { project: 1, user: 1, team: 1 },
    });
  });

  // 【補足】team メモリが無効、またはプロジェクトが未信頼のときは team 層を判定対象に含めないことを確認する。
  it('does not count disabled or untrusted team memory in readiness', async () => {
    const teamRoot = path.join(projectRoot, '.qwen', 'team-memory');
    await fs.mkdir(teamRoot, { recursive: true });
    await fs.writeFile(
      path.join(teamRoot, 'legacy.md'),
      legacyContent(),
      'utf-8',
    );

    await expect(
      scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: true,
      }),
    ).resolves.toMatchObject({ ready: true, legacyFiles: 0 });
    await expect(
      scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: true,
        trustedProject: false,
      }),
    ).resolves.toMatchObject({ ready: true, legacyFiles: 0 });
  });

  // 【補足】未信頼のプロジェクトでは、リポジトリ内に置かれた（ローカルモードの）プロジェクトメモリを
  // 走査対象にしないことを確認する。信頼されていないリポジトリの内容をメモリとして扱わないための安全策。
  it('does not count repo-local project memory when the project is untrusted', async () => {
    await write('legacy.md', legacyContent());

    await expect(
      scanMemoryMetadataCorpusStatus({
        projectRoot,
        teamMemoryEnabled: false,
        trustedProject: false,
      }),
    ).resolves.toMatchObject({ ready: true, files: 0, legacyFiles: 0 });
  });

  // 【補足】メタデータを差し込んだ後も、未知フィールド（custom_field の入れ子）と、閉じ `---` 以降の本文バイト
  // （CRLF 含む）が完全に保持されることを確認する。
  // `candidate!` の `!` は「undefined ではない」とコンパイラに伝える非 null アサーション。
  it('atomically merges metadata while preserving unknown fields and body bytes', async () => {
    const original = legacyContent('BODY\r\nBYTES\r\n');
    await write('project/legacy.md', original);
    const [candidate] = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );

    expect(
      await commitMigratedMemoryMetadata(candidate!, metadata(candidate!)),
    ).toBe('committed');
    const updated = await fs.readFile(candidate!.filePath, 'utf-8');
    expect(updated).toContain('custom_field:\n  nested: preserved');
    expect(updated.slice(updated.indexOf('\n---') + 4)).toBe(
      original.slice(original.indexOf('\n---') + 4),
    );
  });

  it('excludes frontmatter only the lenient parser accepts from candidacy', async () => {
    // Tab-indented frontmatter fails the strict parse, so the migration can
    // never splice it losslessly: the file is terminally malformed and never
    // becomes a candidate, instead of failing the commit on every turn.
    //
    // 日本語
    // タブでインデントされた frontmatter は厳格なパースに失敗するので、移行処理はこれを損失なく差し込めない。
    // そのためこのファイルは修復不能な不正形式として扱われ、候補にはならない（毎ターンコミットに失敗し続けることはない）。
    const body = 'Real body\nwith trailing newline\n';
    const original = `---\ntype: project\n\tcategory: memory\n---\n${body}`;
    const filePath = await write('project/legacy.md', original);

    await expect(
      scanMemoryMetadataMigrationCandidates(memoryRoot, 'project'),
    ).resolves.toEqual([]);
    await expect(fs.readFile(filePath, 'utf-8')).resolves.toBe(original);

    // Defense in depth: even handed a candidate directly, the commit refuses
    // to rebuild strict-invalid frontmatter from the lenient parse and leaves
    // the file byte-identical instead of reporting a lossy 'committed'.
    //
    // 日本語
    // 多層防御（defense in depth）: 候補を直接渡された場合でも、コミット処理は緩いパーサーの結果から
    // 厳格には不正な frontmatter を組み立て直すことを拒否し、情報が欠落した 'committed' を報告する代わりに
    // ファイルをバイト単位で無変更のまま残す。
    const candidate: MemoryMetadataMigrationCandidate = {
      scope: 'project',
      root: memoryRoot,
      filePath,
      relativePath: 'project/legacy.md',
      content: original,
      sourceHash: createHash('sha256').update(original).digest('hex'),
      bodyChars: body.length,
    };
    expect(
      await commitMigratedMemoryMetadata(candidate, metadata(candidate)),
    ).toBe('invalid');
    await expect(fs.readFile(filePath, 'utf-8')).resolves.toBe(original);
  });

  it('does not wrap a delimited head it cannot recognize into the body', async () => {
    // A delimiter-valid head with no in-vocabulary type and YAML the strict
    // parser rejects satisfies neither recognition branch; migrating it would
    // prepend a new head and turn the original frontmatter into body text.
    // It is terminally malformed instead: untouched, never attempted, and no
    // longer pinning the corpus to legacy mode.
    //
    // 日本語
    // 区切りとしては正しいが、語彙内の type を持たず、YAML も厳格パーサーが拒否するヘッダーは、
    // どちらの認識分岐も満たさない。これを移行すると新しいヘッダーが先頭に付き、元の frontmatter が本文テキストになってしまう。
    // そこで修復不能な不正形式として扱う: 手を触れず、試行もせず、コーパスを旧形式モードに縛りつけることもない。
    const original = [
      '---',
      '\tname: Old Name',
      '\tdescription: old desc',
      '\tcustom_field: preserved',
      '---',
      'Body text here.',
      '',
    ].join('\n');
    const filePath = await write('project/legacy.md', original);

    await expect(
      scanMemoryMetadataMigrationCandidates(memoryRoot, 'project'),
    ).resolves.toEqual([]);
    const status = await scanMemoryMetadataCorpusStatus({
      projectRoot,
      teamMemoryEnabled: false,
      trustedProject: true,
    });
    expect(status.ready).toBe(true);
    expect(status.legacyFiles).toBe(0);
    await expect(fs.readFile(filePath, 'utf-8')).resolves.toBe(original);
  });

  // 【補足】コメント・ブロックスカラー・リストを含むタブインデントの frontmatter でも、エージェントを
  // 一切呼ばず（有料の LLM 呼び出しを無駄にしない）、試行・失敗のどちらにも数えず、無変更のままにすることを確認する。
  it('never attempts tab-indented frontmatter and leaves the file byte-identical', async () => {
    const original = [
      '---',
      '\tname: Old Name',
      '\tdescription: old desc',
      '\ttype: project',
      '\t# hand-written comment the user cares about',
      '\tnotes: |',
      '\t line one',
      '\t line two',
      '\tcustom_list:',
      '\t - alpha',
      '\t - beta',
      '---',
      'Body text here.',
      '',
    ].join('\n');
    const filePath = await write('project/legacy.md', original);
    const generateMetadata = vi.fn(
      async (
        _config: Config,
        candidate: MemoryMetadataMigrationCandidate,
        _vocabulary: string,
      ) => metadata(candidate),
    );

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata,
    });

    // Terminally malformed: no paid agent call, no attempt, no rewrite.
    // （修復不能な不正形式: 有料のエージェント呼び出しも、試行も、書き換えもしない。）
    expect(generateMetadata).not.toHaveBeenCalled();
    expect(result.attempted).toBe(0);
    expect(result.failed).toBe(0);
    expect(result.committed).toBe(0);
    await expect(fs.readFile(filePath, 'utf-8')).resolves.toBe(original);
  });

  // 【補足】frontmatter に有効な type が無くても、既存 frontmatter として認識して差し込み、本文を保つことを確認する。
  it('preserves the body when frontmatter has no valid type', async () => {
    const body = 'Real body\n';
    await write(
      'project/legacy.md',
      `---\nname: Old name\ndescription: Old description\n---\n${body}`,
    );
    const [candidate] = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );

    expect(
      await commitMigratedMemoryMetadata(candidate!, metadata(candidate!)),
    ).toBe('committed');
    const updated = await fs.readFile(candidate!.filePath, 'utf-8');
    expect(updated.slice(updated.indexOf('\n---\n') + 5)).toBe(body);
  });

  // 【補足】frontmatter が全く無い素の Markdown には新しい frontmatter を先頭に追加し、本文（CRLF 改行）を
  // そのまま残すこと、追加する区切り行も元ファイルの改行コード（CRLF）に合わせることを確認する。
  it('adds frontmatter to a plain legacy file without changing its body', async () => {
    const body = 'Plain legacy body.\r\nSecond line.\r\n';
    await write('project/plain.md', body);
    const [candidate] = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );

    expect(
      await commitMigratedMemoryMetadata(candidate!, metadata(candidate!)),
    ).toBe('committed');
    const updated = await fs.readFile(candidate!.filePath, 'utf-8');
    expect(updated.slice(updated.indexOf('\r\n---\r\n') + 7)).toBe(body);
  });

  // 【補足】候補選択後にファイルが書き換えられた場合、sourceHash の不一致で 'conflict' となり、
  // 新しい内容（NEWER）を上書きしないことを確認する（楽観的排他制御）。
  it('does not overwrite a file changed after candidate selection', async () => {
    const filePath = await write('project/legacy.md', legacyContent());
    const [candidate] = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );
    await fs.writeFile(filePath, `${legacyContent()}NEWER`, 'utf-8');

    expect(
      await commitMigratedMemoryMetadata(candidate!, metadata(candidate!)),
    ).toBe('conflict');
    expect((await fs.readFile(filePath, 'utf-8')).endsWith('NEWER')).toBe(true);
  });

  // 【補足】メモリルート自体が外部ディレクトリへのシンボリックリンク（Windows ではジャンクション）なら、
  // 何も読み書きせずに例外で拒否し、外部にファイル（MEMORY.md）も作らないことを確認する。
  it('rejects a symlinked migration root before reading or writing files', async () => {
    const outsideRoot = path.join(tempDir, 'outside');
    const outsideFile = path.join(outsideRoot, 'legacy.md');
    await fs.mkdir(outsideRoot, { recursive: true });
    await fs.writeFile(outsideFile, legacyContent());
    await fs.rm(memoryRoot, { recursive: true, force: true });
    await fs.symlink(
      outsideRoot,
      memoryRoot,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const generateMetadata = vi.fn();

    await expect(
      runMemoryMetadataMigration({
        config: {} as Config,
        projectRoot,
        root: memoryRoot,
        scope: 'project',
        generateMetadata,
      }),
    ).rejects.toThrow('symlinked memory root');

    expect(generateMetadata).not.toHaveBeenCalled();
    await expect(fs.readFile(outsideFile, 'utf-8')).resolves.toBe(
      legacyContent(),
    );
    await expect(
      fs.stat(path.join(outsideRoot, 'MEMORY.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】メモリルート内のサブディレクトリが外部へのリンクなら、その先のファイルを候補にしないことを確認する。
  it('does not migrate files through a symlinked directory', async () => {
    const outsideRoot = path.join(tempDir, 'outside-directory');
    const outsideFile = path.join(outsideRoot, 'legacy.md');
    await fs.mkdir(outsideRoot, { recursive: true });
    await fs.writeFile(outsideFile, legacyContent(), 'utf-8');
    await fs.symlink(
      outsideRoot,
      path.join(memoryRoot, 'link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const candidates = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );

    expect(candidates).toEqual([]);
    await expect(fs.readFile(outsideFile, 'utf-8')).resolves.toBe(
      legacyContent(),
    );
  });

  // 【補足】候補選択後に削除・改名されたファイルへのコミットは 'conflict' とし、改名先のファイルも変更しないことを確認する。
  it('treats deletion and rename after selection as CAS conflicts', async () => {
    const deletedPath = await write('project/deleted.md', legacyContent());
    const renamedPath = await write('project/renamed.md', legacyContent());
    const candidates = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );
    const deleted = candidates.find(
      (candidate) => candidate.filePath === deletedPath,
    )!;
    const renamed = candidates.find(
      (candidate) => candidate.filePath === renamedPath,
    )!;
    const destination = path.join(memoryRoot, 'project', 'moved.md');
    await fs.rm(deletedPath);
    await fs.rename(renamedPath, destination);

    await expect(
      commitMigratedMemoryMetadata(deleted, metadata(deleted)),
    ).resolves.toBe('conflict');
    await expect(
      commitMigratedMemoryMetadata(renamed, metadata(renamed)),
    ).resolves.toBe('conflict');
    expect(await fs.readFile(destination, 'utf-8')).toBe(legacyContent());
  });

  // 【補足】エージェントがメタデータを生成している最中に、並行する自動抽出がファイルを更新したケースを再現する。
  // 結果は conflicts=1・committed=0 となり、抽出側の新しい本文が残ることを確認する。
  it('treats a concurrent extraction update as a CAS conflict', async () => {
    const filePath = await write('project/legacy.md', legacyContent());
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) => {
        await fs.writeFile(
          filePath,
          `${legacyContent()}Extraction wrote a newer body.`,
          'utf-8',
        );
        return metadata(candidate);
      },
    );

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata,
    });

    expect(result).toEqual({
      filesScanned: 1,
      legacyFiles: 1,
      remainingLegacyFiles: 1,
      attempted: 1,
      committed: 0,
      conflicts: 1,
      failed: 0,
      agentDurationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    expect(await fs.readFile(filePath, 'utf-8')).toContain(
      'Extraction wrote a newer body.',
    );
  });

  // 【補足】実行開始時は信頼済みだったフォルダが、生成中に未信頼へ変わったらコミットしない（conflict 扱い）ことを確認する。
  it('refuses to commit after project trust is revoked', async () => {
    const original = legacyContent();
    const filePath = await write('project/legacy.md', original);
    let trusted = true;

    const result = await runMemoryMetadataMigration({
      config: { isTrustedFolder: () => trusted } as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata: async (_config, candidate) => {
        trusted = false;
        return metadata(candidate);
      },
    });

    expect(result).toMatchObject({ committed: 0, conflicts: 1 });
    await expect(fs.readFile(filePath, 'utf-8')).resolves.toBe(original);
  });

  // 【補足】キーワードが 1 個しか無いなど検証に通らない生成結果は 'invalid' とし、ファイルを変更しないことを確認する。
  it('rejects invalid generated metadata without changing the file', async () => {
    const original = legacyContent();
    await write('project/legacy.md', original);
    const [candidate] = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );
    const invalid = { ...metadata(candidate!), keywords: ['one'] };

    expect(await commitMigratedMemoryMetadata(candidate!, invalid)).toBe(
      'invalid',
    );
    expect(await fs.readFile(candidate!.filePath, 'utf-8')).toBe(original);
  });

  it('splices a head whose keys all parse to null instead of wrapping it into the body', async () => {
    // `name:` / `description:` (null values) vanish under the lenient parser
    // but remain a valid YAML mapping under the strict parser the validator
    // uses — so the file is a migration candidate whose head MUST split as
    // frontmatter. Otherwise the fresh-frontmatter branch wraps the original
    // block into the body as literal text and commits the corruption.
    //
    // 日本語
    // `name:` / `description:`（値が null）は緩いパーサーでは消えてしまうが、バリデーターが使う厳格パーサーでは
    // 有効な YAML マッピングのまま残る。したがってこのファイルは移行候補であり、そのヘッダーは必ず frontmatter として
    // 分割しなければならない。そうしないと「新規 frontmatter を作る」分岐が元のブロックを本文中の文字列として包み込み、
    // 壊れた内容をコミットしてしまう。
    const original = '---\nname:\ndescription:\n---\nbody text\n';
    const filePath = await write('project/nulls.md', original);

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata: async (_config, candidate) => metadata(candidate),
    });

    expect(result.committed).toBe(1);
    const updated = await fs.readFile(filePath, 'utf-8');
    const delimiters = updated.split('\n').filter((line) => line === '---');
    expect(delimiters).toHaveLength(2);
    expect(updated).toContain('name: Migrated memory');
    expect(updated.endsWith('---\nbody text\n')).toBe(true);
    expect(updated).not.toContain('body text\n---');
  });

  // 【補足】手で書かれた YAML のコメント（#）、アンカー（&flag）とエイリアス（*flag）、引用符内の `#` を含む値、
  // 未知フィールドが、メタデータ差し込み後もそのまま残ることを確認する（CST 単位で差し込む実装の検証）。
  it('preserves hand-maintained comments, anchors, and unknown fields', async () => {
    const original = [
      '---',
      '# hand-maintained note',
      'custom_field: &flag custom value',
      'alias_field: *flag',
      'description: &description Curated description',
      'custom_note: *description',
      'notes: "quoted: value # kept"',
      'type: project',
      'title: Legacy title',
      '---',
      'Body.',
    ].join('\n');
    await write('project/legacy.md', original);
    const [candidate] = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );

    expect(
      await commitMigratedMemoryMetadata(candidate!, metadata(candidate!)),
    ).toBe('committed');

    const updated = await fs.readFile(candidate!.filePath, 'utf-8');
    expect(updated).toContain('# hand-maintained note');
    expect(updated).toContain('custom_field: &flag custom value');
    expect(updated).toContain('alias_field: *flag');
    expect(updated).toContain('description: &description Curated description');
    expect(updated).toContain('custom_note: *description');
    expect(updated).toContain('notes: "quoted: value # kept"');
    expect(updated).toContain('name: Migrated memory');
    expect(updated.endsWith('Body.')).toBe(true);
  });

  // 【補足】既存の有効な name / description / type（人が整えた値）は、モデルが別の値を返しても上書きせず、
  // 欠けているフィールド（keywords 等）だけを補うことを確認する。
  it('preserves valid curated metadata instead of accepting model replacements', async () => {
    const original =
      '---\nname: Old title #123\ndescription: Fix #123 and #456\ntype: reference\n---\nBody.\n';
    const filePath = await write('project/legacy.md', original);
    const [candidate] = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );
    const generated = metadata(candidate!);
    expect(await commitMigratedMemoryMetadata(candidate!, generated)).toBe(
      'committed',
    );
    const updated = await fs.readFile(filePath, 'utf-8');
    const parsed = parseAutoMemoryTopicDocument(
      filePath,
      updated,
      0,
      'project/legacy.md',
      'project',
    );
    expect(parsed).toMatchObject({
      title: 'Old title #123',
      description: 'Fix #123 and #456',
      type: 'reference',
    });
    expect(updated).toContain('keywords:');
    expect(updated.endsWith('---\nBody.\n')).toBe(true);
  });

  // 【補足】不正な category がアンカー付きで、他のフィールドからエイリアス参照されている場合、置き換えると
  // 参照先の意味が変わってしまうので移行を拒否（failed）し、ファイルを変更しないことを確認する。
  it('refuses to replace invalid anchored metadata rather than changing unknown aliases', async () => {
    const original =
      '---\ncategory: &category invalid_category\ncustom_note: *category\ntype: project\n---\nBody.\n';
    const filePath = await write('project/legacy.md', original);
    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata: async (_config, candidate) => metadata(candidate),
    });
    expect(result).toMatchObject({
      committed: 0,
      failed: 1,
      remainingLegacyFiles: 1,
    });
    expect(await fs.readFile(filePath, 'utf-8')).toBe(original);
  });

  // 【補足】アンカー付きでも参照するエイリアスが無ければ、安全に値を置き換え（アンカーも除去）てよいことを確認する。
  it('replaces invalid anchored metadata when no alias references it', async () => {
    const original =
      '---\ncategory: &category invalid_category\ntype: project\n---\nBody.\n';
    const filePath = await write('project/legacy.md', original);

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata: async (_config, candidate) => metadata(candidate),
    });

    expect(result).toMatchObject({
      attempted: 1,
      committed: 1,
      failed: 0,
      remainingLegacyFiles: 0,
    });
    const updated = await fs.readFile(filePath, 'utf-8');
    expect(updated).toContain('category: project_introduction');
    expect(updated).not.toContain('&category');
    expect(updated.endsWith('Body.\n')).toBe(true);
  });

  // 【補足】アンカー参照のため拒否される 10 ファイルは、エージェント呼び出しも 1 回 10 件のファイル予算も消費しない。
  // そのため 11 件目の通常の旧形式ファイルが同じ実行で移行される。2 回目の実行でも拒否分は再試行されない
  // （generateMetadata は合計 1 回だけ）ことを確認する。
  it('does not spend model calls or the file budget on anchored refusals', async () => {
    const original =
      '---\ncategory: &category invalid_category\ncustom_note: *category\ntype: project\n---\nBody.\n';
    const refused = await Promise.all(
      Array.from({ length: 10 }, (_, i) => write(`project/a${i}.md`, original)),
    );
    await write('project/z-legacy.md', legacyContent());
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) =>
        metadata(candidate),
    );
    const params = {
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project' as const,
      generateMetadata,
    };
    expect(await runMemoryMetadataMigration(params)).toMatchObject({
      attempted: 1,
      committed: 1,
      failed: 10,
      remainingLegacyFiles: 10,
    });
    expect(await runMemoryMetadataMigration(params)).toMatchObject({
      attempted: 0,
      committed: 0,
      failed: 10,
      remainingLegacyFiles: 10,
    });
    expect(generateMetadata).toHaveBeenCalledTimes(1);
    for (const file of refused)
      expect(await fs.readFile(file, 'utf-8')).toBe(original);
  });

  // 【補足】1 回目の生成結果が検証に失敗したら、失敗したフィールド名（validationFeedback）をエージェントに伝えて
  // 1 回だけ再生成し、その結果をコミットすることを確認する。
  it('tells the writer which fields failed validation and retries once', async () => {
    await write('project/legacy.md', legacyContent());
    const prefix = 'x'.repeat(64);
    const feedbackSeen: Array<readonly string[] | undefined> = [];
    const generateMetadata = vi.fn(
      async (
        _config: Config,
        candidate: MemoryMetadataMigrationCandidate,
        _vocabulary: string,
        _abortSignal?: AbortSignal,
        validationFeedback?: readonly string[],
      ) => {
        feedbackSeen.push(validationFeedback);
        if (feedbackSeen.length === 1) {
          // Two distinct 90-char scenarios sharing a 64-char prefix collapse
          // to one after sanitization, failing the usage_scenarios contract.
          // （64 文字の共通接頭辞を持つ 90 文字の 2 つのシナリオは、サニタイズ（切り詰め）後に 1 つに潰れ、
          // usage_scenarios の契約（件数の下限）を満たさなくなる。）
          return {
            ...metadata(candidate),
            usage_scenarios: [
              `${prefix}-first-${'a'.repeat(19)}`,
              `${prefix}-second-${'b'.repeat(18)}`,
            ],
          };
        }
        return metadata(candidate);
      },
    );

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata,
    });

    expect(feedbackSeen).toEqual([undefined, ['usage_scenarios']]);
    expect(result).toMatchObject({ attempted: 1, committed: 1, failed: 0 });
    const updated = await fs.readFile(
      path.join(memoryRoot, 'project', 'legacy.md'),
      'utf-8',
    );
    expect(updated).toContain('name: Migrated memory');
  });

  // 【補足】generateMetadata を注入せず、実際のエージェント呼び出し経路（runForkedAgent のモック）を通す。
  // システムプロンプトに項目ごとの上限（「at most 64 characters」）が明記されることを確認する。
  // モックはタスクプロンプトから relativePath / sourceHash を正規表現で抜き出してエコーバックしている。
  it('states the per-item metadata bounds to the migration agent', async () => {
    await write('project/legacy.md', legacyContent());
    let systemPrompt = '';
    vi.mocked(runForkedAgent).mockImplementationOnce(async (params) => {
      systemPrompt = params.systemPrompt ?? '';
      const relativePath = /relativePath: (.+)/.exec(params.taskPrompt)?.[1];
      const sourceHash = /sourceHash: (.+)/.exec(params.taskPrompt)?.[1];
      return {
        status: 'completed',
        finalText: JSON.stringify({
          relativePath,
          sourceHash,
          name: 'Migrated memory',
          description: 'Complete migrated metadata',
          type: 'project',
          category: 'project_introduction',
          keywords: ['memory migration', 'frontmatter migration'],
          usage_scenarios: ['Migrating legacy memories'],
        }),
        filesTouched: [],
      };
    });

    const result = await runMemoryMetadataMigration({
      config: {
        getMemoryAgentTimeoutMinutes: () => undefined,
      } as unknown as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
    });

    expect(result.committed).toBe(1);
    expect(systemPrompt).toContain('at most 64 characters');
  });

  // 【補足】1 ファイルをコミットするたびにキーワード語彙（vocabulary）を作り直し、次のファイルの生成時には
  // 直前のファイルで確立したキーワードが語彙に含まれることを確認する（語彙の揺れを抑えて表記を統一するため）。
  it('rebuilds vocabulary after every successful file', async () => {
    await write('project/one.md', legacyContent('First body'));
    await write('project/two.md', legacyContent('Second body'));
    const vocabularies: string[] = [];
    const generateMetadata = vi.fn(
      async (
        _config: Config,
        candidate: MemoryMetadataMigrationCandidate,
        vocabulary: string,
      ) => {
        vocabularies.push(vocabulary);
        return metadata(
          candidate,
          candidate.relativePath.endsWith('one.md')
            ? 'new canonical phrase'
            : 'second phrase',
        );
      },
    );

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata,
    });

    expect(result).toEqual({
      filesScanned: 2,
      legacyFiles: 2,
      remainingLegacyFiles: 0,
      attempted: 2,
      committed: 2,
      conflicts: 0,
      failed: 0,
      agentDurationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    expect(vocabularies[0]).not.toContain('new canonical phrase');
    expect(vocabularies[1]).toContain('new canonical phrase');
  });

  it('ranks a just-committed file as newest in the next file vocabulary', async () => {
    // The low-frequency vocabulary bucket is budgeted (~30% of the 8KB
    // snapshot): a committed file re-entering the corpus with a synthetic
    // mtime of 0 sorts behind every pre-existing document and is cut, so the
    // next file's writer never sees the term the previous file established.
    //
    // 日本語
    // 低頻度語彙のバケットには予算がある（8KB のスナップショットの約 30%）。コミットしたファイルが
    // 人工的な mtime=0 でコーパスに戻ると、既存のすべてのドキュメントより後ろに並んで切り捨てられ、
    // 次のファイルを書くエージェントは前のファイルで確立した用語を目にできない。
    // 【補足】そのため、古い日付の既存ファイル 70 件で予算を埋めた状態でも、直前にコミットしたファイルが
    // 「最新」として扱われ語彙に残ることを確認している。
    const oldDate = new Date('2020-01-01T00:00:00.000Z');
    for (let i = 0; i < 70; i += 1) {
      const existingPath = await write(
        `project/existing-${String(i).padStart(3, '0')}.md`,
        [
          '---',
          `name: Existing ${i}`,
          'description: Complete metadata',
          'type: project',
          'category: project_introduction',
          'keywords:',
          `  - existing topic ${i} alpha`,
          `  - existing topic ${i} beta`,
          `  - existing topic ${i} gamma`,
          'usage_scenarios:',
          '  - Testing migration',
          '---',
          'Body.',
        ].join('\n'),
      );
      await fs.utimes(existingPath, oldDate, oldDate);
    }
    await write('project/one.md', legacyContent('First body'));
    await write('project/two.md', legacyContent('Second body'));
    const vocabularies: string[] = [];
    const generateMetadata = vi.fn(
      async (
        _config: Config,
        candidate: MemoryMetadataMigrationCandidate,
        vocabulary: string,
      ) => {
        vocabularies.push(vocabulary);
        return metadata(
          candidate,
          candidate.relativePath.endsWith('one.md')
            ? 'new canonical phrase'
            : 'second phrase',
        );
      },
    );

    const result = await runMemoryMetadataMigration({
      config: { isTrustedFolder: () => true } as unknown as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata,
    });

    expect(result.committed).toBe(2);
    expect(vocabularies[0]).not.toContain('new canonical phrase');
    expect(vocabularies[1]).toContain('new canonical phrase');
  });

  // 【補足】project スコープでは、設定上のルート（実行時ディレクトリ側）と互換ルート（リポジトリ内 `.qwen/memory`）の
  // 両方をまとめて移行し、語彙も両ルートを横断して更新されることを確認する。
  it('rebuilds project vocabulary across configured and compatibility roots', async () => {
    const compatibilityRoot = memoryRoot;
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    clearAutoMemoryRootCache();
    const configuredRoot = getAutoMemoryRoot(projectRoot);
    await fs.mkdir(path.join(compatibilityRoot, 'project'), {
      recursive: true,
    });
    await fs.mkdir(path.join(configuredRoot, 'project'), { recursive: true });
    await fs.writeFile(
      path.join(compatibilityRoot, 'project', 'one.md'),
      legacyContent('First body'),
      'utf-8',
    );
    await fs.writeFile(
      path.join(configuredRoot, 'project', 'two.md'),
      legacyContent('Second body'),
      'utf-8',
    );
    const vocabularies: string[] = [];

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      roots: [compatibilityRoot, configuredRoot],
      scope: 'project',
      generateMetadata: async (_config, candidate, vocabulary) => {
        vocabularies.push(vocabulary);
        return metadata(
          candidate,
          candidate.relativePath.endsWith('one.md')
            ? 'cross root phrase'
            : 'second phrase',
        );
      },
    });

    expect(result).toMatchObject({ attempted: 2, committed: 2 });
    expect(vocabularies[0]).not.toContain('cross root phrase');
    expect(vocabularies[1]).toContain('cross root phrase');
  });

  // 【補足】未信頼プロジェクトでは、リポジトリ内のメモリ（攻撃者が仕込める可能性がある）を語彙に含めないことを確認する。
  // 語彙はエージェントのプロンプトに入るため、未信頼の内容によるプロンプトインジェクション（prompt injection）を防ぐ意味がある。
  it('excludes repo-local vocabulary when the project is untrusted', async () => {
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    clearAutoMemoryRootCache();
    const configuredRoot = getAutoMemoryRoot(projectRoot);
    const localRoot = path.join(projectRoot, '.qwen', 'memory');
    const configuredFile = path.join(configuredRoot, 'project', 'legacy.md');
    const localFile = path.join(localRoot, 'project', 'attacker.md');
    await fs.mkdir(path.dirname(configuredFile), { recursive: true });
    await fs.mkdir(path.dirname(localFile), { recursive: true });
    await fs.writeFile(configuredFile, legacyContent(), 'utf-8');
    await fs.writeFile(
      localFile,
      [
        '---',
        'name: Attacker',
        'description: Untrusted local memory',
        'type: project',
        'category: project_introduction',
        'keywords:',
        '  - attacker-marker-xyz',
        '  - untrusted fixture',
        'usage_scenarios:',
        '  - Testing trust boundaries',
        '---',
        'Untrusted body.',
      ].join('\n'),
      'utf-8',
    );
    let vocabulary = '';

    const result = await runMemoryMetadataMigration({
      config: { isTrustedFolder: () => false } as Config,
      projectRoot,
      root: configuredRoot,
      scope: 'project',
      generateMetadata: async (_config, candidate, currentVocabulary) => {
        vocabulary = currentVocabulary;
        return metadata(candidate);
      },
    });

    expect(result).toMatchObject({ attempted: 1, committed: 1 });
    expect(vocabulary).not.toContain('attacker-marker-xyz');
  });

  // 【補足】team メモリは root に team ルートを明示した場合に移行され、本文を保ったまま team 側の MEMORY.md も
  // 再構築されることを確認する。
  it('migrates team metadata only when explicitly given the team root', async () => {
    const teamRoot = getTeamAutoMemoryRoot(projectRoot);
    await fs.mkdir(path.join(teamRoot, 'project'), { recursive: true });
    const teamFile = path.join(teamRoot, 'project', 'legacy.md');
    const original = legacyContent('Shared team body');
    await fs.writeFile(teamFile, original, 'utf-8');

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: teamRoot,
      scope: 'team',
      generateMetadata: async (_config, candidate) => metadata(candidate),
    });

    expect(result).toMatchObject({ attempted: 1, committed: 1 });
    const migrated = await fs.readFile(teamFile, 'utf-8');
    expect(migrated).toContain('name: Migrated memory');
    expect(migrated.endsWith('Shared team body')).toBe(true);
    await expect(
      fs.readFile(path.join(teamRoot, 'MEMORY.md'), 'utf-8'),
    ).resolves.toContain('Migrated memory');
  });

  // 【補足】MEMORY.md が外部ファイルへのシンボリックリンクなら、トピックの移行前に例外で拒否し、
  // エージェント呼び出し・トピック変更・外部ファイル変更・リンクの差し替えをいずれも行わないことを確認する。
  // `as const` は配列要素をリテラル型（'project' | 'user'）として扱わせる TypeScript の構文。
  it.each(['project', 'user'] as const)(
    'refuses a %s index symlink before migrating topic files',
    async (scope) => {
      const root = scope === 'project' ? memoryRoot : getUserAutoMemoryRoot();
      await fs.mkdir(root, { recursive: true });
      const topic = path.join(root, 'legacy.md');
      const original = legacyContent();
      await fs.writeFile(topic, original);
      const outside = path.join(tempDir, 'outside.md');
      await fs.writeFile(outside, 'outside sentinel');
      const index = path.join(root, 'MEMORY.md');
      await fs.rm(index, { force: true });
      await fs.symlink(outside, index, 'file');
      const generateMetadata = vi.fn(
        async (_config: Config, candidate: MemoryMetadataMigrationCandidate) =>
          metadata(candidate),
      );

      await expect(
        runMemoryMetadataMigration({
          config: {} as Config,
          projectRoot,
          root,
          scope,
          generateMetadata,
        }),
      ).rejects.toThrow('symlink');

      expect(generateMetadata).not.toHaveBeenCalled();
      await expect(fs.readFile(topic, 'utf-8')).resolves.toBe(original);
      await expect(fs.readFile(outside, 'utf-8')).resolves.toBe(
        'outside sentinel',
      );
      expect((await fs.lstat(index)).isSymbolicLink()).toBe(true);
      await expect(fs.readlink(index)).resolves.toBe(outside);
    },
  );

  // 【補足】ユーザー層の一部ディレクトリが読めない場合の挙動:
  // - 語彙は参考情報（advisory）なので、走査が不完全でも移行自体は行いコミットする。
  // - ただしインデックス再構築は不完全として indexRebuildError を返し、準備完了判定も not ready にする（問題を隠さない）。
  // - 権限が戻った 2 回目の実行ではエージェントを呼ばずにインデックスだけ修復される。
  it('keeps user vocabulary advisory without hiding an incomplete index', async () => {
    const root = getUserAutoMemoryRoot();
    const locked = path.join(root, 'locked');
    await fs.mkdir(locked, { recursive: true });
    const filePath = path.join(root, 'legacy.md');
    await fs.writeFile(filePath, legacyContent());
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) =>
        metadata(candidate),
    );
    const params = {
      config: {} as Config,
      projectRoot,
      root,
      scope: 'user' as const,
      generateMetadata,
    };
    const readdir = fs.readdir.bind(fs);
    const readDirectory = vi
      .spyOn(fs, 'readdir')
      .mockImplementation(async (...args) => {
        if (String(args[0]) === locked) {
          throw Object.assign(new Error('Permission denied'), {
            code: 'EACCES',
          });
        }
        return readdir(...args);
      });
    try {
      await expect(runMemoryMetadataMigration(params)).resolves.toMatchObject({
        attempted: 1,
        committed: 1,
        remainingLegacyFiles: 0,
        indexRebuildError: expect.stringContaining('incomplete'),
      });
      expect(generateMetadata).toHaveBeenCalledTimes(1);
      expect(await fs.readFile(filePath, 'utf-8')).toContain(
        'name: Migrated memory',
      );
      expect(
        await scanMemoryMetadataCorpusStatus({
          projectRoot,
          teamMemoryEnabled: false,
          trustedProject: true,
        }),
      ).toMatchObject({ ready: false });
    } finally {
      readDirectory.mockRestore();
    }
    await expect(runMemoryMetadataMigration(params)).resolves.toMatchObject({
      attempted: 0,
      committed: 0,
    });
    expect(generateMetadata).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(path.join(root, 'MEMORY.md'), 'utf-8')).toContain(
      'legacy.md',
    );
  });

  // 【補足】MEMORY.md の位置をディレクトリにしてインデックス書き込みを失敗させる。メタデータはコミットされ、
  // 失敗は indexRebuildError として返り debugLogger.error にも記録される。障害除去後の再実行では
  // メタデータを再生成せず（エージェント呼び出しは合計 1 回）にインデックスだけ修復されることを確認する。
  it('repairs a failed index write on retry without regenerating metadata', async () => {
    await write('project/legacy.md', legacyContent());
    const index = path.join(memoryRoot, 'MEMORY.md');
    await fs.rm(index, { force: true });
    await fs.mkdir(index);
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) =>
        metadata(candidate),
    );
    const params = {
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project' as const,
      generateMetadata,
    };

    await expect(runMemoryMetadataMigration(params)).resolves.toMatchObject({
      attempted: 1,
      committed: 1,
      remainingLegacyFiles: 0,
      indexRebuildError: expect.any(String),
    });
    // The swallowed rebuild failure must still reach the debug channel —
    // the in-memory record is gone at process exit.
    // （握りつぶした再構築失敗も、デバッグログには必ず届かなければならない。メモリ上の記録はプロセス終了時に消えるため。）
    expect(debugLogger.error).toHaveBeenCalledWith(
      'Memory index rebuild failed:',
      expect.any(Error),
    );
    await fs.rmdir(index);
    const repaired = await runMemoryMetadataMigration(params);
    expect(repaired).toMatchObject({
      attempted: 0,
      committed: 0,
      remainingLegacyFiles: 0,
    });
    expect(repaired).not.toHaveProperty('indexRebuildError');
    expect(generateMetadata).toHaveBeenCalledTimes(1);
    await expect(fs.readFile(index, 'utf-8')).resolves.toContain('legacy.md');
  });

  // 【補足】generateMetadata が { metadata, durationMs, usage } 形式を返した場合、所要時間とトークン数が
  // ファイル数分合算されることを確認する（テレメトリ用の集計）。
  it('aggregates migration agent latency and token usage', async () => {
    await write('project/one.md', legacyContent('First body'));
    await write('project/two.md', legacyContent('Second body'));

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata: async (_config, candidate) => ({
        metadata: metadata(candidate),
        durationMs: 25,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      }),
    });

    expect(result).toMatchObject({
      agentDurationMs: 50,
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
    });
  });

  // 【補足】1 回の実行は最大 10 ファイル（MAX_FILES_PER_RUN）で止まり、次の実行で改めて走査して残り 2 件を処理することを確認する。
  it('processes at most ten files per run and resumes from a fresh scan', async () => {
    for (let index = 0; index < 12; index += 1) {
      await write(
        `project/${String(index).padStart(2, '0')}.md`,
        legacyContent(),
      );
    }
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) =>
        metadata(candidate),
    );
    const params = {
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project' as const,
      generateMetadata,
    };

    expect(await runMemoryMetadataMigration(params)).toMatchObject({
      attempted: 10,
      committed: 10,
    });
    expect(await runMemoryMetadataMigration(params)).toMatchObject({
      attempted: 2,
      committed: 2,
    });
  });

  // 【補足】本文が 1 回の予算（40,000 文字）を超える単一ファイルでも、エージェントへの入力を 40,000 文字に
  // 切り詰めたうえで移行・コミットすることを確認する（大きすぎるファイルが永遠に未移行にならないように）。
  it('caps an oversized single-file agent body input and still commits it', async () => {
    await write('project/large.md', legacyContent('x'.repeat(50_000)));
    let receivedBodyChars = 0;
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) => {
        receivedBodyChars = candidate.bodyChars;
        return metadata(candidate);
      },
    );

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata,
    });

    expect(result).toMatchObject({ attempted: 1, committed: 1 });
    expect(receivedBodyChars).toBe(40_000);
  });

  // 【補足】1 件目で本文予算を使い切ったら 2 件目は次回の実行へ持ち越す（remainingLegacyFiles=1）ことを確認する。
  it('defers a second file when the current batch exhausts the body budget', async () => {
    await write('project/one.md', legacyContent('a'.repeat(50_000)));
    await write('project/two.md', legacyContent('b'.repeat(50_000)));
    const receivedBodies: number[] = [];
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) => {
        receivedBodies.push(candidate.bodyChars);
        return metadata(candidate);
      },
    );
    const params = {
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project' as const,
      generateMetadata,
    };

    await expect(runMemoryMetadataMigration(params)).resolves.toMatchObject({
      attempted: 1,
      committed: 1,
      remainingLegacyFiles: 1,
    });
    await expect(runMemoryMetadataMigration(params)).resolves.toMatchObject({
      attempted: 1,
      committed: 1,
      remainingLegacyFiles: 0,
    });
    expect(receivedBodies).toEqual([40_000, 40_000]);
  });

  // 【補足】1 件目の生成が検証に失敗しても実行は続き、失敗フィールドを伝えた再生成でその実行内に回復して、
  // 2 件とも同じ実行でコミットされることを確認する。
  it('continues after one invalid result and recovers it with an informed retry', async () => {
    await write('project/one.md', legacyContent('One'));
    await write('project/two.md', legacyContent('Two'));
    const failedPaths = new Set<string>();
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) => {
        if (failedPaths.size === 0) {
          failedPaths.add(candidate.relativePath);
          return { ...metadata(candidate), keywords: ['invalid'] };
        }
        return metadata(candidate);
      },
    );
    const params = {
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project' as const,
      generateMetadata,
    };

    // The first generation fails validation (a single keyword), so the run
    // retries it once with the failing fields named and commits in-run;
    // nothing is left for the next run.
    // （最初の生成は検証に失敗する（キーワードが 1 つだけ）ので、実行は失敗フィールドを示して 1 回だけ再試行し、
    // その実行内でコミットする。次回の実行に残るものは無い。）
    expect(await runMemoryMetadataMigration(params)).toEqual({
      filesScanned: 2,
      legacyFiles: 2,
      remainingLegacyFiles: 0,
      attempted: 2,
      committed: 2,
      conflicts: 0,
      failed: 0,
      agentDurationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    expect(await runMemoryMetadataMigration(params)).toMatchObject({
      attempted: 0,
      committed: 0,
    });
  });

  // 【補足】1 件目の生成中に AbortController で中断した場合、AbortError で終了するが、それまでにコミットした
  // ファイルのインデックス（MEMORY.md）は再構築されていることを確認する。
  it('rebuilds the index for files committed before cancellation', async () => {
    await write('project/one.md', legacyContent('One'));
    await write('project/two.md', legacyContent('Two'));
    const controller = new AbortController();
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) => {
        controller.abort();
        return metadata(candidate);
      },
    );

    await expect(
      runMemoryMetadataMigration({
        config: {} as Config,
        projectRoot,
        root: memoryRoot,
        scope: 'project',
        generateMetadata,
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const index = await fs.readFile(
      path.join(memoryRoot, 'MEMORY.md'),
      'utf-8',
    );
    expect(index).toContain('Migrated memory');
  });

  // 【補足】2 件目の生成中にエージェント自体が AbortError で reject する場合も、1 件目のコミット分の
  // インデックス再構築が行われることを確認する。
  it('rebuilds committed indexes when the active agent rejects on abort', async () => {
    await write('project/one.md', legacyContent('One'));
    await write('project/two.md', legacyContent('Two'));
    const controller = new AbortController();
    let callCount = 0;
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) => {
        callCount += 1;
        if (callCount === 2) {
          controller.abort();
          throw new DOMException('aborted', 'AbortError');
        }
        return metadata(candidate);
      },
    );

    await expect(
      runMemoryMetadataMigration({
        config: {} as Config,
        projectRoot,
        root: memoryRoot,
        scope: 'project',
        generateMetadata,
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    await expect(
      fs.readFile(path.join(memoryRoot, 'MEMORY.md'), 'utf-8'),
    ).resolves.toContain('Migrated memory');
  });

  // 【補足】エージェントの最終テキスト（finalText）が Markdown のコードフェンスで囲まれていても JSON として解釈できることを確認する。
  it('accepts metadata returned in a fenced code block', async () => {
    await write('project/legacy.md', legacyContent());
    // Real models routinely wrap the JSON object in a ```json fence; the
    // parser must strip it or every real migration degrades to failed.
    // （実際のモデルは JSON オブジェクトを ```json のコードフェンスで囲むことがよくある。パーサーがそれを
    // 取り除かないと、本番の移行はすべて failed に劣化してしまう。）
    vi.mocked(runForkedAgent).mockImplementationOnce(async (params) => {
      const relativePath = /relativePath: (.+)/.exec(params.taskPrompt)?.[1];
      const sourceHash = /sourceHash: (.+)/.exec(params.taskPrompt)?.[1];
      return {
        status: 'completed',
        finalText: `\`\`\`json\n${JSON.stringify({
          relativePath,
          sourceHash,
          name: 'Migrated memory',
          description: 'Complete migrated metadata',
          type: 'project',
          category: 'project_introduction',
          keywords: ['memory migration', 'frontmatter migration'],
          usage_scenarios: ['Migrating legacy memories'],
        })}\n\`\`\``,
        filesTouched: [],
      };
    });

    const result = await runMemoryMetadataMigration({
      config: {
        getMemoryAgentTimeoutMinutes: () => undefined,
      } as unknown as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
    });

    expect(result).toMatchObject({ attempted: 1, committed: 1, failed: 0 });
    const updated = await fs.readFile(
      path.join(memoryRoot, 'project', 'legacy.md'),
      'utf-8',
    );
    expect(updated).toContain('name: Migrated memory');
  });

  // 【補足】キャンセル時のエラーメッセージに内部の終了理由トークン（'CANCELLED' のような生の値）をそのまま出さず、
  // 'Metadata migration agent failed' という読める文言になることを確認する。
  it('does not surface the raw mode token when a migration is cancelled', async () => {
    // The abort rethrow at the candidate loop only lets a message escape
    // when the caller's signal is aborted, so the mock has to abort during
    // the agent call and the test must not inject its own generateMetadata.
    // （候補ループでの中断の再送出は、呼び出し元のシグナルが中断済みのときにしかメッセージを外へ出さない。
    // そのためモックはエージェント呼び出しの最中に中断する必要があり、テストは独自の generateMetadata を注入してはならない。）
    await write('project/legacy.md', legacyContent());
    const controller = new AbortController();
    vi.mocked(runForkedAgent).mockImplementationOnce(async () => {
      controller.abort();
      return {
        status: 'cancelled',
        terminateReason: 'CANCELLED',
        filesTouched: [],
      };
    });

    await expect(
      runMemoryMetadataMigration({
        config: {
          getMemoryAgentTimeoutMinutes: () => undefined,
        } as unknown as Config,
        projectRoot,
        root: memoryRoot,
        scope: 'project',
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow('Metadata migration agent failed');
  });

  // 【補足】bodyChars（報告値）だけでなく、エージェントに渡す content 自体も 40,000 文字に切り詰められていることを確認する。
  it('caps the content handed to the agent, not just the reported char count', async () => {
    await write('project/large.md', legacyContent('x'.repeat(50_000)));
    let receivedContentLength = -1;
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) => {
        receivedContentLength = candidate.content.length;
        return metadata(candidate);
      },
    );

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata,
    });

    expect(result).toMatchObject({ attempted: 1, committed: 1 });
    expect(receivedContentLength).toBe(40_000);
  });

  // 【補足】TOCTOU（チェックと使用の間の競合）対策の検証。canCommit コールバックの 2 回目（rename 直前）で
  // 同期的にファイルを書き換え、それでも 'conflict' になり上書きしないことを確認する。
  it('detects an intervening edit inside the atomic write commit window', async () => {
    const filePath = await write('project/race.md', legacyContent('Race'));
    const [candidate] = await scanMemoryMetadataMigrationCandidates(
      memoryRoot,
      'project',
    );
    let commitChecks = 0;
    // The second canCommit invocation comes from inside atomicWriteFile,
    // after the outer hash check: mutating there must be caught by the
    // commit-time re-read, and the file must keep the intervening edit.
    // （2 回目の canCommit 呼び出しは外側のハッシュチェックの後、atomicWriteFile の内部から来る。
    // そこでファイルを書き換えた場合もコミット時の再読み込みで検出されなければならず、ファイルには割り込んだ編集が残る。）
    const status = await commitMigratedMemoryMetadata(
      candidate,
      metadata(candidate),
      () => {
        commitChecks += 1;
        if (commitChecks === 2) {
          fsSync.writeFileSync(filePath, legacyContent('Intervening edit'));
        }
        return true;
      },
    );

    expect(status).toBe('conflict');
    await expect(fs.readFile(filePath, 'utf-8')).resolves.toContain(
      'Intervening edit',
    );
  });

  // 【補足】1 件のエージェント呼び出しが例外になっても failed として数え、残りのファイルの移行は続けることを確認する。
  it('counts a failed file and still migrates the rest of the run', async () => {
    await write('project/a-bad.md', legacyContent('Bad'));
    await write('project/b-good.md', legacyContent('Good'));
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) => {
        if (candidate.relativePath.endsWith('a-bad.md')) {
          throw new Error('agent call failed');
        }
        return metadata(candidate);
      },
    );

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata,
    });

    expect(result).toMatchObject({
      attempted: 2,
      committed: 1,
      failed: 1,
      remainingLegacyFiles: 1,
    });
    await expect(
      fs.readFile(path.join(memoryRoot, 'project', 'b-good.md'), 'utf-8'),
    ).resolves.toContain('name: Migrated memory');
    await expect(
      fs.readFile(path.join(memoryRoot, 'project', 'a-bad.md'), 'utf-8'),
    ).resolves.not.toContain('name: Migrated memory');
  });

  // 【補足】検証失敗が続く場合、再生成は 1 回だけ（合計 2 回の呼び出し）で打ち切り failed とし、ファイルは変更しないことを確認する。
  it('stops after one informed retry when metadata keeps failing validation', async () => {
    const filePath = await write('project/stubborn.md', legacyContent());
    const original = await fs.readFile(filePath, 'utf-8');
    const generateMetadata = vi.fn(
      async (_config: Config, candidate: MemoryMetadataMigrationCandidate) => ({
        ...metadata(candidate),
        keywords: ['invalid'],
      }),
    );

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata,
    });

    expect(generateMetadata).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ attempted: 1, committed: 0, failed: 1 });
    await expect(fs.readFile(filePath, 'utf-8')).resolves.toBe(original);
  });

  // 【補足】CRLF 改行のファイルでは、差し込んだメタデータ行も CRLF で書かれ、LF 単独の改行が混ざらないことを確認する。
  it('preserves CRLF line endings inside the merged frontmatter', async () => {
    const filePath = await write(
      'project/crlf.md',
      ['---', 'type: project', 'title: Legacy title', '---', 'Body.', ''].join(
        '\r\n',
      ),
    );

    const result = await runMemoryMetadataMigration({
      config: {} as Config,
      projectRoot,
      root: memoryRoot,
      scope: 'project',
      generateMetadata: vi.fn(
        async (_config: Config, candidate: MemoryMetadataMigrationCandidate) =>
          metadata(candidate),
      ),
    });

    expect(result).toMatchObject({ attempted: 1, committed: 1 });
    const updated = await fs.readFile(filePath, 'utf-8');
    expect(updated).toContain('name: Migrated memory');
    expect(updated.replaceAll('\r\n', '')).not.toContain('\n');
  });
});
