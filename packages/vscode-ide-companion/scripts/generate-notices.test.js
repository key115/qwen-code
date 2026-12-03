/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// scripts/generate-notices.js（VS Code 拡張や Web Shell に同梱する第三者ライブラリの
// ライセンス表記ファイル NOTICES.txt を生成するスクリプト）の各関数を検証する。
// 依存ツリーの走査（collectDependencies）、LICENSE / NOTICE ファイルの探索、
// repository URL の正規化、ライセンス本文が見つからないときの MIT 代替文生成などを扱う。
// ライセンス表記の欠落や誤りは配布物のライセンス違反につながるため、細かいケースまで固定している。
// 多くのテストは一時ディレクトリに偽の node_modules を作り、実際のファイルシステム上で動作を確認する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import {
  collectDependencies,
  findLicenseFile,
  findNoticeFile,
  findSupplementaryLicenseFiles,
  getFallbackLicenseText,
  normalizeRepositoryUrl,
  runNoticeGeneration,
} from './generate-notices.js';

describe('ExcelJS browser source notices', () => {
  // 【補足】実際にインストールされている依存（ExcelJS のブラウザ版が使うもの）から NOTICES を生成し、
  // 期待するバージョン（古い uuid@8 / jszip@3.10.1 ではない）が載ること、scripts/licenses/ に置いた
  // 補完用ライセンス本文（saxes、pako の zlib ライセンス）が全文含まれること、
  // 「License text not found.」が 1 件も無いこと、ログの依存数と見出し数が一致することを確認する。
  // fs.writeFile はスパイで差し替え、追跡対象の NOTICES.txt を実際には書き換えない。
  it('uses installed dependencies and preserves their complete licenses', async () => {
    const write = vi.spyOn(fs, 'writeFile').mockImplementation(async () => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runNoticeGeneration({});
      expect(write).toHaveBeenCalledTimes(1);
      const notices = String(write.mock.calls[0][1]);
      for (const key of [
        'exceljs@4.4.0',
        'uuid@11.1.1',
        'jszip@3.10.2',
        'buffer@5.2.1',
        'inherits@2.0.3',
      ]) {
        expect(notices).toContain(`\n${key}\n`);
      }
      expect(notices).not.toContain('\nuuid@8.3.2\n');
      expect(notices).not.toContain('\njszip@3.10.1\n');
      expect(notices).toContain('Copyright (c) 2012 Raynos.');
      expect(notices).toContain(
        await fs.readFile(
          new URL('./licenses/saxes-5.0.1.txt', import.meta.url),
          'utf-8',
        ),
      );
      const pakoNotice = notices
        .split('\npako@1.0.11\n')[1]
        .split(
          '============================================================\n',
        )[0];
      expect(pakoNotice).toContain(
        (
          await fs.readFile(
            new URL('./licenses/pako-1.0.11-zlib.txt', import.meta.url),
            'utf-8',
          )
        ).trim(),
      );
      expect(pakoNotice).toContain("This software is provided 'as-is'");
      expect(pakoNotice).toContain('1995-2013 Jean-loup Gailly and Mark Adler');
      expect(pakoNotice).toContain(
        '2014-2017 Vitaly Puzrin and Andrey Tupitsin',
      );
      expect(pakoNotice).toContain(
        '3. This notice may not be removed or altered from any source distribution.',
      );
      expect(notices).not.toContain('License text not found.');
      const noticeCount = [
        ...notices.matchAll(/^={60}\n(?=[^\n]+@[^\n]+\n\()/gm),
      ].length;
      expect(log).toHaveBeenCalledWith(`Total dependencies: ${noticeCount}`);
    } finally {
      write.mockRestore();
      log.mockRestore();
    }
  });
});

describe('runNoticeGeneration', () => {
  it('skips generation during dependency-only worktree setup', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // Stubbed no-op so a regression that drops the early return rewrites the
    // tracked NOTICES.txt instead of merely failing this assertion.
    //
    // 日本語
    // 何もしないスタブにしておく。早期 return が消える退行が起きたとき、このアサーションが
    // 失敗するだけでなく、追跡対象の NOTICES.txt を実際に書き換えてしまうのを防ぐため。
    // 【補足】QWEN_SKIP_NOTICE_GENERATION=1 はワークツリー作成時（scripts/setup-worktree.js）の
    // 依存インストールで生成を省くためのフラグ。
    const write = vi.spyOn(fs, 'writeFile').mockImplementation(async () => {});

    try {
      await runNoticeGeneration({
        npm_lifecycle_event: 'generate:notices',
        QWEN_SKIP_NOTICE_GENERATION: '1',
      });

      expect(log).toHaveBeenCalledWith(
        'Skipping VS Code notice generation during worktree bootstrap.',
      );
      expect(write).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      write.mockRestore();
    }
  });

  it('still generates notices when the skip flag is absent', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Empty dependency graph: main() reaches the write without touching the
    // real node_modules, and a failing main() cannot process.exit the worker.
    //
    // 日本語
    // 依存グラフを空にする。こうすると main() は実際の node_modules に触れずに書き込みまで到達し、
    // main() が失敗しても process.exit でテストのワーカープロセスを終了させることがない。
    const read = vi.spyOn(fs, 'readFile').mockImplementation(async (file) => {
      const name = String(file);
      if (name.endsWith('package.json')) {
        return JSON.stringify({ dependencies: {} });
      }
      throw Object.assign(new Error(`ENOENT: ${name}`), { code: 'ENOENT' });
    });
    const write = vi.spyOn(fs, 'writeFile').mockImplementation(async () => {});

    try {
      await runNoticeGeneration({ npm_lifecycle_event: 'generate:notices' });

      expect(write).toHaveBeenCalledTimes(1);
      expect(String(write.mock.calls[0]?.[1])).toContain(
        'third-party software notices and license terms',
      );
    } finally {
      log.mockRestore();
      error.mockRestore();
      read.mockRestore();
      write.mockRestore();
    }
  });
});

describe('findLicenseFile', () => {
  let packageDir;

  beforeEach(async () => {
    packageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'notices-test-'));
  });

  afterEach(async () => {
    await fs.rm(packageDir, { recursive: true, force: true });
  });

  // Regression guard: the Linux CI drift check runs generation and comparison
  // on the same case-sensitive filesystem, so a revert to case-sensitive
  // matching would produce consistent-but-wrong output and pass the check.
  // This asserts the lookup resolves a mixed-case file regardless of platform.
  //
  // 日本語
  // 回帰防止。Linux CI のドリフトチェック（生成結果とコミット済みファイルの差分検査）は、生成も比較も
  // 同じ大文字小文字を区別するファイルシステム上で行うので、大文字小文字を区別する一致に戻ってしまっても
  // 「一貫しているが間違った」出力になり、チェックを通ってしまう。
  // そこで、プラットフォームによらず大文字小文字が混在したファイル名を解決できることをここで確認する。
  it('resolves a mixed-case license file', async () => {
    await fs.writeFile(path.join(packageDir, 'License'), 'MIT');

    const resolved = await findLicenseFile(packageDir);

    expect(resolved).toBe(path.join(packageDir, 'License'));
  });

  // 【補足】JSZip は LICENSE.markdown という珍しい名前でライセンスを持つため、それも探索対象になっていることを確認する。
  // 続くテストでは、複数候補があるときは LICENSE を優先すること、package.json の licenseFile 指定
  // （ここでは COPYING）を尊重すること、見つからなければ undefined を返すことを確認する。
  it('finds JSZip’s LICENSE.markdown attribution', async () => {
    await fs.writeFile(
      path.join(packageDir, 'LICENSE.markdown'),
      'JSZip license',
    );
    expect(await findLicenseFile(packageDir)).toBe(
      path.join(packageDir, 'LICENSE.markdown'),
    );
  });

  it('prefers LICENSE over other variants', async () => {
    await fs.writeFile(path.join(packageDir, 'LICENSE'), 'Apache-2.0');
    await fs.writeFile(path.join(packageDir, 'LICENSE.md'), 'MIT');

    const resolved = await findLicenseFile(packageDir);

    expect(resolved).toBe(path.join(packageDir, 'LICENSE'));
  });

  it('honors the package.json licenseFile hint', async () => {
    await fs.writeFile(path.join(packageDir, 'COPYING'), 'GPL');

    const resolved = await findLicenseFile(packageDir, 'COPYING');

    expect(resolved).toBe(path.join(packageDir, 'COPYING'));
  });

  it('returns undefined when no license file exists', async () => {
    const resolved = await findLicenseFile(packageDir);

    expect(resolved).toBeUndefined();
  });
});

describe('collectDependencies', () => {
  let root;

  beforeEach(async () => {
    // realpath: on macOS the temp dir sits behind /var -> /private/var, and
    // the traversal reports real directories.
    // （訳）realpath を取る理由: macOS では一時ディレクトリが /var -> /private/var のシンボリックリンクの
    // 先にあり、走査結果は実パスで報告されるため、期待値と比較できるよう実パスに揃える。
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'notices-tree-')),
    );
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】指定ディレクトリを作り、package.json を書き込むヘルパー（偽のパッケージを作る）。
  async function writePackage(dir, manifest) {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify(manifest),
    );
  }

  // 【補足】node_modules/@qwen-code/core がワークスペースパッケージへのシンボリックリンク
  // （Windows でも作れる 'junction'）になっている場合、リンク先の依存（nested）は辿って収集するが、
  // ワークスペースパッケージ自身（自社コード）は NOTICES に載せないことを確認する。
  it('follows a workspace link to its dependencies without listing it', async () => {
    const companion = path.join(root, 'packages', 'companion');
    const core = path.join(root, 'packages', 'core');
    await writePackage(companion, { name: 'companion' });
    await writePackage(core, {
      name: '@qwen-code/core',
      version: '0.1.0',
      dependencies: { nested: '^1.0.0' },
    });
    await writePackage(path.join(core, 'node_modules', 'nested'), {
      name: 'nested',
      version: '1.0.0',
    });
    await fs.mkdir(path.join(root, 'node_modules', '@qwen-code'), {
      recursive: true,
    });
    await fs.symlink(
      core,
      path.join(root, 'node_modules', '@qwen-code', 'core'),
      'junction',
    );
    const dependencies = new Map();

    await collectDependencies(
      '@qwen-code/core',
      companion,
      dependencies,
      new Set(),
    );

    expect([...dependencies.values()]).toEqual([
      {
        name: 'nested',
        version: '1.0.0',
        dir: path.join(core, 'node_modules', 'nested'),
      },
    ]);
  });

  // 【補足】ExcelJS 経由の依存のうち、ブラウザ版では使われない Node 専用のもの（archiver、unzipper、tmp）
  // は除外し、jszip は残すことを確認する。ただし除外は「ExcelJS から辿った場合だけ」で、
  // 別経路で archiver を直接収集すれば載ることも確認する。
  it('excludes only ExcelJS Node-only branches while retaining other consumers', async () => {
    await writePackage(path.join(root, 'node_modules', 'exceljs'), {
      name: 'exceljs',
      version: '4.4.0',
      dependencies: { archiver: '*', unzipper: '*', tmp: '*', jszip: '*' },
    });
    for (const name of ['archiver', 'unzipper', 'tmp', 'jszip']) {
      await writePackage(path.join(root, 'node_modules', name), {
        name,
        version: '1.0.0',
      });
    }
    const dependencies = new Map();
    await collectDependencies('exceljs', root, dependencies, new Set());
    expect([...dependencies.keys()]).toEqual(['exceljs@4.4.0', 'jszip@1.0.0']);
    await collectDependencies('archiver', root, dependencies, new Set());
    expect(dependencies.has('archiver@1.0.0')).toBe(true);
  });

  it('resolves each dependency from the nearest node_modules above it', async () => {
    const companion = path.join(root, 'packages', 'companion');
    await writePackage(companion, { name: 'companion' });
    await writePackage(path.join(root, 'node_modules', 'hoisted'), {
      name: 'hoisted',
      version: '2.0.0',
      dependencies: { leaf: '^3.0.0' },
    });
    // The nested copy wins over the hoisted one for the package that nests it.
    // （訳）入れ子にしたパッケージにとっては、巻き上げ（hoist）された版よりも入れ子の版が優先される。
    // 【補足】Node のモジュール解決と同じく「自分に最も近い node_modules」から探すことを確認している。
    await writePackage(
      path.join(root, 'node_modules', 'hoisted', 'node_modules', 'leaf'),
      { name: 'leaf', version: '3.1.0' },
    );
    await writePackage(path.join(root, 'node_modules', 'leaf'), {
      name: 'leaf',
      version: '4.0.0',
    });
    const dependencies = new Map();

    await collectDependencies('hoisted', companion, dependencies, new Set());

    expect([...dependencies.keys()]).toEqual(['hoisted@2.0.0', 'leaf@3.1.0']);
  });

  // 【補足】bundledDevDependencies（バンドルに同梱される devDependencies の宣言）に存在しない
  // パッケージがあればエラーにし、既存の NOTICES.txt を不完全な内容で上書きしないことを確認する。
  it('rejects missing bundled seeds without overwriting committed attribution', async () => {
    await writePackage(root, { bundledDevDependencies: ['missing-package'] });
    const output = path.join(root, 'NOTICES.txt');
    await fs.writeFile(output, 'EXISTING ATTRIBUTION');
    await expect(
      runNoticeGeneration({}, { packageDir: root, bundledOnly: true }),
    ).rejects.toThrow('missing-package');
    expect(await fs.readFile(output, 'utf8')).toBe('EXISTING ATTRIBUTION');
  });

  // 【補足】--bundled モード（Web Shell のようにバンドルに同梱される依存だけを対象にする）の検証。
  //  1. collectDependencies は通常の dependencies に加え、bundledDevDependencies に宣言された
  //     devDependency（bundled）とその依存（leaf）を収集し、未宣言の dev ツール（unused）は収集しない。
  //  2. bundledOnly で生成した NOTICES には同梱物（bundled の LICENSE と NOTICE.md、leaf）だけが載り、
  //     unused や ordinary は載らない。
  //  3. 同じことを CLI（node generate-notices.js --bundled <dir>）として別プロセスで実行しても、
  //     関数呼び出しと同一の出力になる。
  it('includes declared bundled dev dependencies and their notices, excluding other dev tools', async () => {
    const workspace = path.join(root, 'packages', 'web-shell');
    await writePackage(workspace, {
      name: '@qwen-code/web-shell',
      version: '1.0.0',
      bundledDevDependencies: ['bundled'],
      dependencies: { ordinary: '1.0.0' },
      devDependencies: { bundled: '1.0.0', unused: '1.0.0' },
    });
    await fs.mkdir(path.join(root, 'node_modules', '@qwen-code'), {
      recursive: true,
    });
    await fs.symlink(
      workspace,
      path.join(root, 'node_modules', '@qwen-code', 'web-shell'),
      'junction',
    );
    for (const name of ['ordinary', 'unused', 'extra'])
      await writePackage(path.join(root, 'node_modules', name), {
        name,
        version: '1.0.0',
        license: 'MIT',
      });
    const bundled = path.join(root, 'node_modules', 'bundled');
    await writePackage(bundled, {
      name: 'bundled',
      version: '1.0.0',
      dependencies: { leaf: '1.0.0' },
      bundledDevDependencies: ['extra'],
    });
    await fs.writeFile(path.join(bundled, 'LICENSE'), 'BUNDLED LICENSE');
    await fs.writeFile(path.join(bundled, 'NOTICE.md'), 'DERIVED CODE CREDIT');
    await writePackage(path.join(root, 'node_modules', 'leaf'), {
      name: 'leaf',
      version: '1.0.0',
      license: 'MIT',
    });
    const dependencies = new Map();
    await collectDependencies(
      '@qwen-code/web-shell',
      root,
      dependencies,
      new Set(),
    );
    expect([...dependencies.keys()]).toEqual([
      'ordinary@1.0.0',
      'bundled@1.0.0',
      'leaf@1.0.0',
    ]);
    await runNoticeGeneration({}, { packageDir: workspace, bundledOnly: true });
    const notice = await fs.readFile(
      path.join(workspace, 'NOTICES.txt'),
      'utf8',
    );
    expect(notice).toContain('bundled@1.0.0');
    expect(notice).toContain('BUNDLED LICENSE');
    expect(notice).toContain('DERIVED CODE CREDIT');
    expect(notice).toContain('leaf@1.0.0');
    expect(notice).not.toContain('unused');
    expect(notice).not.toContain('ordinary');
    await fs.unlink(path.join(workspace, 'NOTICES.txt'));
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./generate-notices.js', import.meta.url)),
        '--bundled',
        workspace,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, QWEN_SKIP_NOTICE_GENERATION: '' },
      },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(await fs.readFile(path.join(workspace, 'NOTICES.txt'), 'utf8')).toBe(
      notice,
    );
  });
});

// 【補足】package.json の repository フィールドは、オブジェクト形式・URL 文字列・
// GitHub 短縮形（user/repo、github:user/repo）・git:// / git+https:// / scp 形式（git@host:path）
// など表記ゆれが大きい。NOTICES に載せるため、閲覧可能な https URL に正規化できることを確認する。
describe('normalizeRepositoryUrl', () => {
  it('returns object-form repository urls unchanged', () => {
    expect(
      normalizeRepositoryUrl({
        type: 'git',
        url: 'git+https://github.com/nodejs/undici.git',
      }),
    ).toBe('git+https://github.com/nodejs/undici.git');
  });

  it('accepts string-form repository urls', () => {
    expect(
      normalizeRepositoryUrl(
        'https://github.com/theKashey/react-remove-scroll-bar',
      ),
    ).toBe('https://github.com/theKashey/react-remove-scroll-bar');
  });

  it('expands bare GitHub shorthand strings', () => {
    expect(normalizeRepositoryUrl('yargs/cliui')).toBe(
      'https://github.com/yargs/cliui',
    );
  });

  it('expands github:-prefixed shorthand strings', () => {
    expect(
      normalizeRepositoryUrl('github:anthropics/anthropic-sdk-typescript'),
    ).toBe('https://github.com/anthropics/anthropic-sdk-typescript');
  });

  it('normalizes git://, git+https:// and scp-style string urls', () => {
    expect(
      normalizeRepositoryUrl('git://github.com/komagata/eastasianwidth.git'),
    ).toBe('https://github.com/komagata/eastasianwidth.git');
    expect(
      normalizeRepositoryUrl('git+https://github.com/jsdom/tr46.git'),
    ).toBe('https://github.com/jsdom/tr46.git');
    expect(
      normalizeRepositoryUrl('git@github.com:kwsites/file-exists.git'),
    ).toBe('https://github.com/kwsites/file-exists.git');
  });

  it('returns undefined for absent or empty repository values', () => {
    expect(normalizeRepositoryUrl(undefined)).toBeUndefined();
    expect(normalizeRepositoryUrl({})).toBeUndefined();
    expect(normalizeRepositoryUrl('   ')).toBeUndefined();
  });
});

// 【補足】Apache-2.0 などでは NOTICE ファイルの同梱が求められるため、その探索ロジックを確認する
// （大文字小文字の混在、NOTICE の優先、存在しない場合）。
describe('findNoticeFile', () => {
  let packageDir;

  beforeEach(async () => {
    packageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'notices-test-'));
  });

  afterEach(async () => {
    await fs.rm(packageDir, { recursive: true, force: true });
  });

  it('resolves a mixed-case NOTICE file', async () => {
    await fs.writeFile(path.join(packageDir, 'Notice'), 'Apache ECharts');

    const resolved = await findNoticeFile(packageDir);

    expect(resolved).toBe(path.join(packageDir, 'Notice'));
  });

  it('prefers NOTICE over NOTICE.txt', async () => {
    await fs.writeFile(path.join(packageDir, 'NOTICE'), 'notice');
    await fs.writeFile(path.join(packageDir, 'NOTICE.txt'), 'notice.txt');

    const resolved = await findNoticeFile(packageDir);

    expect(resolved).toBe(path.join(packageDir, 'NOTICE'));
  });

  it('returns undefined when no NOTICE file exists', async () => {
    const resolved = await findNoticeFile(packageDir);

    expect(resolved).toBeUndefined();
  });
});

describe('findSupplementaryLicenseFiles', () => {
  let packageDir;

  beforeEach(async () => {
    packageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'notices-test-'));
  });

  afterEach(async () => {
    await fs.rm(packageDir, { recursive: true, force: true });
  });

  it('lists files in the licenses directory sorted', async () => {
    await fs.mkdir(path.join(packageDir, 'licenses'));
    await fs.writeFile(path.join(packageDir, 'licenses', 'LICENSE-d3'), 'BSD');
    await fs.writeFile(path.join(packageDir, 'licenses', 'LICENSE-abc'), 'MIT');

    const resolved = await findSupplementaryLicenseFiles(packageDir);

    expect(resolved).toEqual([
      path.join(packageDir, 'licenses', 'LICENSE-abc'),
      path.join(packageDir, 'licenses', 'LICENSE-d3'),
    ]);
  });

  // 【補足】補足ライセンスは小文字の licenses/ ディレクトリのみを対象とし、REUSE 仕様の
  // 大文字 LICENSES/（SPDX ID 名のファイル群）は対象外とすることを確認する。
  it('ignores the uppercase REUSE-style LICENSES directory', async () => {
    await fs.mkdir(path.join(packageDir, 'LICENSES'));
    await fs.writeFile(
      path.join(packageDir, 'LICENSES', 'Apache-2.0.txt'),
      'Apache-2.0',
    );

    const resolved = await findSupplementaryLicenseFiles(packageDir);

    expect(resolved).toEqual([]);
  });

  it('returns an empty list when the package has no licenses directory', async () => {
    const resolved = await findSupplementaryLicenseFiles(packageDir);

    expect(resolved).toEqual([]);
  });
});

// 【補足】ライセンスファイルを同梱していないパッケージ向けに、package.json の license が MIT の場合だけ
// 標準 MIT 文面を生成する代替処理（getFallbackLicenseText）の検証。
// author の書式（文字列 / オブジェクト / ホームページ付き文字列 / 無し）ごとの著作権表示行を確認する。
describe('getFallbackLicenseText', () => {
  it('returns standard MIT text with the copyright holder from a string author', () => {
    const text = getFallbackLicenseText('MIT', 'Wilson Page');

    expect(text).toContain('Standard MIT license text');
    expect(text).toContain('Copyright (c) Wilson Page');
    expect(text).toContain('Permission is hereby granted, free of charge');
  });

  // MIT requires the permission notice to be included verbatim; the
  // fallback body must carry the canonical disclaimer wording so every
  // regenerated NOTICES.txt entry matches the other MIT entries.
  //
  // 日本語
  // MIT ライセンスは許諾表示を一字一句そのまま含めることを求める。代替本文も正規の免責文言を持ち、
  // 再生成されたどの NOTICES.txt のエントリも他の MIT エントリと一致するようにしなければならない。
  // 【補足】過去に "THE USE OF OTHER DEALINGS" という誤記があったため、その不在も確認している【推測】。
  it('emits the canonical MIT disclaimer wording verbatim', () => {
    const text = getFallbackLicenseText('MIT', undefined);

    expect(text).toContain(
      'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
    );
    expect(text).not.toContain('THE USE OF OTHER DEALINGS');
  });

  it('reads the author name from object-form authors', () => {
    const text = getFallbackLicenseText('MIT', { name: 'Junyoung Choi' });

    expect(text).toContain('Copyright (c) Junyoung Choi');
  });

  it('strips the trailing homepage from npm author strings', () => {
    const text = getFallbackLicenseText(
      'MIT',
      'Junyoung Choi <fluke8259@gmail.com> (https://rokt33r.github.io)',
    );

    expect(text).toContain('Copyright (c) Junyoung Choi <fluke8259@gmail.com>');
    expect(text).not.toContain('rokt33r.github.io');
  });

  it('omits the copyright line when no author is declared', () => {
    const text = getFallbackLicenseText('MIT', undefined);

    expect(text).toContain('Permission is hereby granted, free of charge');
    expect(text).not.toContain('Copyright (c)');
  });

  it('returns undefined for non-MIT declarations', () => {
    expect(getFallbackLicenseText('Apache-2.0', 'Some Author')).toBeUndefined();
    expect(getFallbackLicenseText(undefined, 'Some Author')).toBeUndefined();
  });
});
