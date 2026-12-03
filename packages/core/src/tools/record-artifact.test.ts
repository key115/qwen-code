/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: record_artifact ツール（record-artifact.ts の RecordArtifactTool）の単体テスト。
// record_artifact は、モデルが作ったファイル・URL・管理リソースを「成果物（artifact）」として登録し、
// クライアントの成果物パネルに表示させるためのツール。実ファイルを一時ディレクトリに作って検証する。
// 検証の大きな柱:
//   1. 3 種のロケーター（url / managedId / workspacePath）ごとの登録結果（storage の推定、title/description の扱い）
//   2. workspacePath の正規化（相対/絶対/Windows 区切り/ワークツリー/シンボリックリンク経由）
//   3. ディレクトリ指定時のファイル単位への展開（上限 100 件、深さ制限、node_modules やロックファイルの除外）
//   4. セキュリティ: ワークスペース外への脱出（../、絶対パス、シンボリックリンク、UNC パス）の拒否、
//      表示用文字列への HTML/スクリプト/制御文字の混入拒否、URL の認証情報拒否
//   5. 成功を装わないこと（失敗時は artifacts を返さず、llmContent に「Recorded artifact」を含めない）
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeFakeConfig } from '../test-utils/config.js';
import { ToolErrorType } from './tool-error.js';
import type { ToolResult } from './tools.js';
import {
  RecordArtifactTool,
  type RecordArtifactParams,
} from './record-artifact.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】テスト全体で共有する定数。RECORDED は成功時の llmContent に含まれる文言で、
// 失敗ケースで「含まれないこと」を確認するのに使う。WORKTREE は git ワークツリー配下の作業ディレクトリを模したパス。
const signal = new AbortController().signal;
const RES = 'https://example.com/resource';
const RECORDED = 'Recorded artifact';
const WORKTREE = path.join('.qwen', 'worktrees', 'my-feature');

// 【補足】targetDir（ワークスペースルート）と cwd を同じにした偽 Config でツールを作る。
function makeTool(targetDir = '/') {
  return new RecordArtifactTool(makeFakeConfig({ targetDir, cwd: targetDir }));
}

function run(params: RecordArtifactParams, tool = makeTool()) {
  return tool.build(params).execute(signal);
}

/** Building `params` (may be ill-typed on purpose) on a fresh tool throws. （新しいツールで `params`（わざと型を外していることがある）を build すると例外になることを確認する。`as never` は型チェックを黙らせるためのキャスト） */
function expectBuildThrows(params: object, message: RegExp) {
  expect(() => makeTool().build(params as never)).toThrow(message);
}

// 【補足】一時ディレクトリを作り、realpath で実パスに解決して返す。macOS では /tmp が /private/tmp への
// シンボリックリンクなので、解決しておかないとパス比較がずれる。
async function tempDir(prefix: string) {
  return realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
}

/** llmContent contains (or matches) every `has` and none of `lacks`. （llmContent が `has` のすべてを含み（正規表現なら一致し）、`lacks` のどれも含まないことを確認する） */
function expectText(
  result: ToolResult,
  has: Array<string | RegExp>,
  lacks: string[] = [],
) {
  const text = String(result.llmContent);
  for (const s of has) {
    if (typeof s === 'string') expect(text).toContain(s);
    else expect(text).toMatch(s);
  }
  for (const s of lacks) expect(text).not.toContain(s);
}

// 【補足】結果確認用ヘルパー群:
//   expectFirst  … 成功し、1 件目の成果物が指定内容を含む
//   expectAll    … 成功し、成果物配列全体が指定内容に一致（toMatchObject は部分一致）
//   expectFailed … 指定のエラー種別で失敗し、成果物を 1 件も返さない
function expectFirst(result: ToolResult, artifact: object) {
  expect(result.error).toBeUndefined();
  expect(result.artifacts?.[0]).toMatchObject(artifact);
}

function expectAll(result: ToolResult, artifacts: object[]) {
  expect(result.error).toBeUndefined();
  expect(result.artifacts).toMatchObject(artifacts);
}

function expectFailed(result: ToolResult, type: ToolErrorType) {
  expect(result.error?.type).toBe(type);
  expect(result.artifacts).toBeUndefined();
}

// 【補足】一時ワークスペースを作るファクトリー。subdir を渡すと root 配下のそのディレクトリを cwd にする
// （ワークツリー内で作業しているセッションの再現に使う）。返り値は record（登録実行）、write（ファイル作成）、
// cleanup（後片付け）を備えたオブジェクト。
async function createWorkspace(subdir?: string) {
  const root = await tempDir('record-artifact-');
  const cwd = subdir ? path.join(root, subdir) : root;
  if (subdir) {
    await mkdir(cwd, { recursive: true });
  }
  const tool = makeTool(cwd);
  return {
    root,
    cwd,
    tool,
    record: (title: string, workspacePath: string) =>
      run({ title, workspacePath }, tool),
    async write(rel: string, content = 'artifact-bytes', base = cwd) {
      const abs = path.join(base, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, content);
      return abs;
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe('RecordArtifactTool', () => {
  // 【補足】テスト中に作った一時ディレクトリ等の後片付け関数をためておき、afterEach でまとめて実行する。
  // splice(0) は配列を空にしつつ中身を取り出すイディオム。
  const workspaces: Array<{ cleanup: () => Promise<void> }> = [];

  afterEach(async () => {
    await Promise.all(
      workspaces.splice(0).map((workspace) => workspace.cleanup()),
    );
  });

  async function workspace(subdir?: string) {
    const created = await createWorkspace(subdir);
    workspaces.push(created);
    return created;
  }

  function removeLater(target: string, recursive = false) {
    workspaces.push({ cleanup: () => rm(target, { recursive, force: true }) });
  }

  /** A tmpdir symlink aliasing `root`, removed after the test. （`root` を指す別名シンボリックリンクを tmpdir に作る。テスト後に削除される） */
  async function aliasOf(root: string, label: string) {
    const alias = path.join(
      os.tmpdir(),
      `record-artifact-${label}-${process.pid}-${Date.now()}`,
    );
    await symlink(root, alias);
    removeLater(alias);
    return alias;
  }

  /** `secret.csv` in a fresh directory outside every workspace. （どのワークスペースにも属さない新しいディレクトリに `secret.csv` を作る。脱出検証の標的用） */
  async function outsideSecret(prefix: string) {
    const outside = await tempDir(prefix);
    const secret = path.join(outside, 'secret.csv');
    await writeFile(secret, 'secret');
    removeLater(outside, true);
    return secret;
  }

  // 【補足】ツール説明文で別ツール（Artifact tool）へ誘導しないこと。
  it('does not point the model at the Artifact tool', () => {
    expect(makeTool().description).not.toContain('Artifact tool');
  });

  // ---- 【補足】ここから: ロケーターごとの基本的な登録結果 ----
  // url 指定はリソースにアクセスせず、storage: 'external_url' として記録するだけ。
  it('records a link artifact without touching the resource', async () => {
    const url = 'https://example.com/tables/orders';
    const metadata = { table: 'orders' };
    const result = await run({ title: 'Table details', url, metadata });

    expectAll(result, [
      { title: 'Table details', storage: 'external_url', url, metadata },
    ]);
  });

  it('records a managed artifact with inferred storage', async () => {
    await expect(
      run({ title: 'Managed preview', managedId: 'ext-123' }),
    ).resolves.toMatchObject({
      artifacts: [
        { title: 'Managed preview', storage: 'managed', managedId: 'ext-123' },
      ],
    });
  });

  // 【補足】ワークスペースのファイルを登録すると、title はファイル名になり、呼び出し側の title は description に回る。
  // そのとき metadata.derivedFromTitle: true（タイトルが由来を変えた印）が付く。llmContent には状態・パスが出る。
  it('records a cwd-relative workspace file as a root-relative canonical path', async () => {
    const ws = await workspace();
    await ws.write('reports/summary.html', '<html>ok</html>');

    const result = await ws.record('Workspace report', 'reports/summary.html');

    expectAll(result, [
      {
        title: 'summary.html',
        description: 'Workspace report',
        storage: 'workspace',
        workspacePath: 'reports/summary.html',
        sizeBytes: '<html>ok</html>'.length,
        metadata: { derivedFromTitle: true },
      },
    ]);
    expectText(result, [
      'Recorded artifact "summary.html".',
      'status: available',
      'workspacePath: reports/summary.html',
      `resolvedPath: ${path.join(ws.cwd, 'reports/summary.html')}`,
    ]);
  });

  it('keeps an explicit description for a workspace file', async () => {
    const ws = await workspace();
    await ws.write('reports/summary.html', 'ok');

    const result = await run(
      {
        title: 'Workspace report',
        description: 'Daily export',
        workspacePath: 'reports/summary.html',
      },
      ws.tool,
    );

    expectFirst(result, {
      title: 'summary.html',
      description: 'Daily export',
    });
    expect(result.artifacts?.[0]?.metadata).toBeUndefined();
  });

  it('keeps caller metadata when the filename becomes the title', async () => {
    const ws = await workspace();
    await ws.write('reports/summary.html', 'ok');

    const result = await run(
      {
        title: 'Workspace report',
        workspacePath: 'reports/summary.html',
        metadata: { note: 'kept' },
      },
      ws.tool,
    );

    expectFirst(result, {
      title: 'summary.html',
      description: 'Workspace report',
      metadata: { note: 'kept', derivedFromTitle: true },
    });
  });

  // 【補足】derivedFromTitle は内部で付ける印なので、呼び出し側が勝手に付けた値は捨てる（偽装防止）。
  it('ignores a caller-supplied derivedFromTitle marker', async () => {
    const ws = await workspace();
    await ws.write('reports/summary.html', 'ok');

    const result = await run(
      {
        title: 'summary.html',
        description: 'FINAL approved numbers',
        workspacePath: 'reports/summary.html',
        metadata: { derivedFromTitle: true, note: 'kept' },
      },
      ws.tool,
    );

    expectFirst(result, {
      title: 'summary.html',
      description: 'FINAL approved numbers',
      metadata: { note: 'kept' },
    });
  });

  // 【補足】metadata がちょうど上限 4096 バイトのとき、derivedFromTitle を足すと上限を超えるので、
  // 印は付けず（description も作らず）上限内に収めることを確認する。
  it('records a full metadata bag without the derived-title marker', async () => {
    const ws = await workspace();
    await ws.write('reports/summary.html', 'ok');
    const overhead = Buffer.byteLength('{"pad":""}', 'utf8');
    const metadata = { pad: 'x'.repeat(4096 - overhead) };
    expect(Buffer.byteLength(JSON.stringify(metadata), 'utf8')).toBe(4096);

    const result = await run(
      {
        title: 'Q3 report',
        workspacePath: 'reports/summary.html',
        metadata,
      },
      ws.tool,
    );

    expect(result.error).toBeUndefined();
    const stored = result.artifacts?.[0];
    expect(stored).toMatchObject({
      title: 'summary.html',
      workspacePath: 'reports/summary.html',
      metadata,
    });
    expect(stored?.description).toBeUndefined();
    expect(stored?.metadata).not.toHaveProperty('derivedFromTitle');
    expect(
      Buffer.byteLength(JSON.stringify(stored?.metadata), 'utf8'),
    ).toBeLessThanOrEqual(4096);
  });

  it('describes a workspace recording by its filename', async () => {
    const ws = await workspace();

    expect(
      ws.tool
        .build({
          title: 'Workspace report',
          workspacePath: 'reports/summary.html',
        })
        .getDescription(),
    ).toBe('Recording artifact summary.html');
    expect(
      ws.tool.build({ title: 'Table details', url: RES }).getDescription(),
    ).toBe('Recording artifact Table details');
  });

  it('does not copy a filename that already matches the caller title into the description', async () => {
    const ws = await workspace();
    await ws.write('reports/summary.html', 'ok');

    const result = await ws.record('summary.html', 'reports/summary.html');

    expectFirst(result, { title: 'summary.html' });
    expect(result.artifacts?.[0]).not.toHaveProperty('description');
  });

  // 【補足】ファイル名が前後空白を含む、または 200 文字超でタイトルとして保存できない場合は、
  // ファイル名を title にせず呼び出し側の title をそのまま使う。
  it('keeps the caller title when the filename has leading whitespace', async () => {
    const ws = await workspace();
    await ws.write('reports/ summary.html', 'ok');

    const result = await ws.record('Workspace report', 'reports/ summary.html');

    expectFirst(result, {
      title: 'Workspace report',
      workspacePath: 'reports/ summary.html',
    });
    expect(result.artifacts?.[0]).not.toHaveProperty('description');
  });

  it('keeps the caller title when the filename is too long to store', async () => {
    const ws = await workspace();
    const name = 'a'.repeat(201);
    await ws.write(name, 'x');

    const result = await ws.record('Caller title', name);

    expectFirst(result, { title: 'Caller title', workspacePath: name });
    expect(result.artifacts?.[0]).not.toHaveProperty('description');
  });

  // ---- 【補足】ここから: workspacePath の正規化（どんな書き方でもワークスペースルート相対の / 区切りにそろえる）----
  it('normalizes a cwd-absolute workspace path to the canonical relative path', async () => {
    const ws = await workspace();
    const abs = await ws.write('report.csv', 'a,b\n1,2\n');

    const result = await ws.record('CSV report', abs);

    expectFirst(result, { storage: 'workspace', workspacePath: 'report.csv' });
    expectText(result, ['status: available', 'workspacePath: report.csv']);
  });

  it('accepts a POSIX double-slash absolute locator inside the workspace', async () => {
    if (process.platform === 'win32') return;
    const ws = await workspace();
    const abs = await ws.write('report.csv', 'a,b\n');

    expectFirst(await ws.record('Double slash', `/${abs}`), {
      workspacePath: 'report.csv',
    });
  });

  // 【補足】長さ制限（500 文字）は正規化後のパスにかかるので、入力の絶対パスが長くても通る。
  it('accepts a long absolute locator when the canonical path is short', async () => {
    const deep = Array.from({ length: 50 }, () => 'dddddddddd').join(path.sep);
    const ws = await workspace(deep);
    const abs = await ws.write('a.csv', '1');
    expect(abs.length).toBeGreaterThan(500);

    expectFirst(await ws.record('Deep', abs), { workspacePath: 'a.csv' });
  });

  // 【補足】POSIX ではバックスラッシュはファイル名に使える普通の文字。実在すればそのまま記録する。
  // 一方、次のテストのように実在しない場合は Windows 区切りとみなして / に変換する。
  it('records a POSIX filename that contains a literal backslash', async () => {
    if (process.platform === 'win32') return;
    const ws = await workspace();
    await ws.write('reports\\summary.csv', 'a,b\n');

    expectFirst(await ws.record('Literal backslash', 'reports\\summary.csv'), {
      title: 'reports\\summary.csv',
      workspacePath: 'reports\\summary.csv',
    });
  });

  it('normalizes Windows-style relative separators to posix', async () => {
    const ws = await workspace();
    await ws.write('reports/summary.html', '<html>ok</html>');

    expectFirst(
      await ws.record('Windows-style relative report', 'reports\\summary.html'),
      { workspacePath: 'reports/summary.html' },
    );
  });

  // 【補足】ワークツリー（.qwen/worktrees/my-feature）内のセッションでは、cwd 相対で解決したうえで、
  // 結び付いたワークスペースルートからの相対パスとして記録する。
  it('canonicalizes a worktree-relative path against the bound workspace root', async () => {
    const ws = await workspace(WORKTREE);
    await ws.write('report.csv', 'a,b\n');

    const result = await ws.record('Worktree report', 'report.csv');

    const canonical = '.qwen/worktrees/my-feature/report.csv';
    expectFirst(result, { workspacePath: canonical });
    expectText(result, [`workspacePath: ${canonical}`]);
  });

  // 【補足】相対パスは cwd 基準のみ。cwd に無いからといってルート側の同名ファイルを勝手に拾わない
  // （別のファイルを誤って登録するのを防ぐ）。
  it('does not fall back to the workspace root when a relative path misses in the worktree cwd', async () => {
    const ws = await workspace(WORKTREE);
    await ws.write('docs/review.md', '# review', ws.root);

    const result = await ws.record('Root review', 'docs/review.md');

    expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
    expectText(result, [], [RECORDED]);
  });

  it('accepts an absolute path inside the bound workspace from a worktree session', async () => {
    const ws = await workspace(WORKTREE);
    const abs = await ws.write('docs/review.md', '# review', ws.root);

    expectFirst(await ws.record('Absolute review', abs), {
      workspacePath: 'docs/review.md',
    });
  });

  it('accepts an absolute path that names the workspace through a symlink prefix', async () => {
    const ws = await workspace();
    await ws.write('report.csv', 'a,b\n');
    const alias = await aliasOf(ws.root, 'alias');

    expectFirst(
      await ws.record('Symlink prefix', path.join(alias, 'report.csv')),
      { workspacePath: 'report.csv' },
    );
  });

  // 【補足】別名経由のパスで親ディレクトリが存在しない場合、「ワークスペース外」ではなく
  // 「見つからない」と報告する（実パス解決できないだけで脱出ではないため、誤解を招くエラーにしない）。
  it('reports missing instead of outside when a symlink-root absolute path has no parent', async () => {
    const ws = await workspace();
    const alias = await aliasOf(ws.root, 'missing');

    const result = await ws.record(
      'Missing parent',
      path.join(alias, 'no-such-dir', 'a.csv'),
    );

    expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
    expectText(result, [], ['outside the workspace']);
  });

  // ---- 【補足】ここから: 登録できないファイル種別・状態 ----
  // \u202e（右から左への上書き、RLO）は表示上ファイル名を偽装できる文字。安全な名前のリンク経由でも、
  // 解決後の正規パスが表示安全性チェックに引っかかれば拒否する。
  it('rejects a canonical workspacePath that fails display safety checks', async () => {
    const ws = await workspace();
    const nasty = await ws.write('reports/actual\u202eforged.csv', 'x');
    await symlink(nasty, path.join(ws.cwd, 'safe.csv'));

    expectFailed(
      await ws.record('Safe link', 'safe.csv'),
      ToolErrorType.INVALID_TOOL_PARAMS,
    );
  });

  // 【補足】FIFO（名前付きパイプ）は通常ファイルではないので拒否。mkfifo が使えない環境ではスキップ。
  it('rejects a fifo workspacePath', async () => {
    if (process.platform === 'win32') return;
    const ws = await workspace();
    const created = spawnSync('mkfifo', [path.join(ws.cwd, 'pipe.fifo')]);
    if (created.status !== 0) return;

    expectFailed(
      await ws.record('Fifo', 'pipe.fifo'),
      ToolErrorType.TARGET_NOT_REGULAR_FILE,
    );
  });

  // 【補足】root 実行など権限ビットが効かない環境ではテストできないので skipIf で飛ばす。
  // chmod 0 で読めなくしたディレクトリ配下は PERMISSION_DENIED に分類される。finally で権限を戻すのは後片付けのため。
  it.skipIf(!arePermissionBitsEnforced())(
    'classifies an unreadable path as permission denied',
    async () => {
      const ws = await workspace();
      await ws.write('hidden/a.csv', 'x');
      const hidden = path.join(ws.cwd, 'hidden');
      await chmod(hidden, 0);
      try {
        expectFailed(
          await ws.record('Hidden', 'hidden/a.csv'),
          ToolErrorType.PERMISSION_DENIED,
        );
      } finally {
        await chmod(hidden, 0o755);
      }
    },
  );

  // 【補足】存在しないパスでは成功を装わず FILE_NOT_FOUND を返し、モデルが修正できるよう
  // 入力パスをエラー文に含める。
  it('rejects a wrong workspace-folder prefix instead of reporting success', async () => {
    const ws = await workspace();
    await ws.write('report.csv', 'a,b\n');

    const result = await ws.record('Wrong prefix', 'w/agent/report.csv');

    expectFailed(result, ToolErrorType.FILE_NOT_FOUND);
    expectText(
      result,
      ['file not found', 'report.csv', 'w/agent/'],
      [RECORDED],
    );
  });

  it('rejects a missing workspace file instead of reporting success', async () => {
    const ws = await workspace();

    const result = await ws.record('Missing', 'missing.csv');

    expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
    expectText(result, [], [RECORDED]);
  });

  it('rejects an empty directory workspacePath', async () => {
    const ws = await workspace();
    await mkdir(path.join(ws.cwd, 'reports'));

    const result = await ws.record('Directory', 'reports');

    expectFailed(result, ToolErrorType.TARGET_IS_DIRECTORY);
    expectText(result, ['no recordable files'], [RECORDED]);
  });

  // ---- 【補足】ここから: ディレクトリ指定時の展開 ----
  // ディレクトリを指定すると中のファイルを 1 件ずつ成果物にする。隠しファイル（.hidden）と
  // Office のロックファイル（~$lock）は除外し、サブディレクトリ由来のものには expandedFromDirectory の印を付ける。
  it('expands a directory workspacePath into per-file artifacts', async () => {
    const ws = await workspace();
    await ws.write('reports/a.xlsx', 'xlsx');
    await ws.write('reports/b.docx', 'docx');
    await ws.write('reports/.hidden.xlsx', 'hidden');
    await ws.write('reports/~$lock.xlsx', 'lock');
    await ws.write('reports/nested/c.pptx', 'pptx');

    const result = await ws.record('Daily reports', 'reports');

    const expanded = (title: string, workspacePath: string) => ({
      title,
      storage: 'workspace',
      workspacePath,
      description: 'Daily reports',
    });
    expectAll(result, [
      expanded('a.xlsx', 'reports/a.xlsx'),
      expanded('b.docx', 'reports/b.docx'),
      {
        ...expanded('c.pptx', 'reports/nested/c.pptx'),
        metadata: { expandedFromDirectory: true },
      },
    ]);
    expectText(result, ['Expanded directory', 'reports/a.xlsx'], [RECORDED]);
  });

  // 【補足】展開は最大 100 件。切り捨てたことは llmContent で明示し、モデルが全件登録済みと誤解しないようにする。
  it('discloses the 100-file cap when expanding a large directory', async () => {
    const ws = await workspace();
    for (let index = 0; index < 101; index++) {
      await ws.write(`reports/f${String(index).padStart(3, '0')}.txt`, 'x');
    }

    const result = await ws.record('Many', 'reports');

    expect(result.error).toBeUndefined();
    expect(result.artifacts).toHaveLength(100);
    expectText(result, [/first 100 files/i]);
  });

  // 【補足】node_modules のような「ゴミ」ディレクトリ自体やその配下を展開対象にするのは拒否する。
  it('rejects expanding a junk directory root', async () => {
    const ws = await workspace();
    await ws.write('node_modules/pkg/index.js', 'js');

    expectFailed(
      await ws.record('Deps', 'node_modules'),
      ToolErrorType.TARGET_IS_DIRECTORY,
    );
  });

  it('rejects expanding a path nested under a junk directory', async () => {
    const ws = await workspace();
    await ws.write('node_modules/react/index.js', 'js');

    const result = await ws.record('React', 'node_modules/react');

    expectFailed(result, ToolErrorType.TARGET_IS_DIRECTORY);
    expectText(result, ['skipped directory']);
  });

  // 【補足】名前が trim で変わる（前後に空白がある）ファイルは展開時にスキップし、件数を報告する。
  it('skips expansion children whose names are not trim-stable', async () => {
    const ws = await workspace();
    await ws.write('notes/keep.txt', 'ok');
    await ws.write('notes/ report.txt', 'space');

    const result = await ws.record('Notes', 'notes');

    expectAll(result, [{ workspacePath: 'notes/keep.txt' }]);
    expectText(result, [/Skipped 1 files/i]);
  });

  // 【補足】ワークツリーの作業ディレクトリ自体（'.'）はワークスペースルート扱いで、丸ごと展開はしない。
  it('rejects recording the worktree cwd as a directory', async () => {
    const ws = await workspace(WORKTREE);
    await ws.write('keep.xlsx', 'xlsx');

    const result = await ws.record('Worktree root', '.');

    expectFailed(result, ToolErrorType.TARGET_IS_DIRECTORY);
    expectText(result, ['workspace root']);
  });

  it('expands a subdirectory inside a worktree session', async () => {
    const ws = await workspace(WORKTREE);
    await ws.write('reports/a.xlsx', 'xlsx');
    await ws.write('reports/b.docx', 'docx');

    expectAll(await ws.record('Worktree reports', 'reports'), [
      { workspacePath: '.qwen/worktrees/my-feature/reports/a.xlsx' },
      { workspacePath: '.qwen/worktrees/my-feature/reports/b.docx' },
    ]);
  });

  it('skips junk directories and lock files when expanding a directory', async () => {
    const ws = await workspace();
    await ws.write('reports/keep.xlsx', 'xlsx');
    await ws.write('reports/node_modules/skip.txt', 'skip');
    await ws.write('reports/~$lock.xlsx', 'lock');

    const result = await ws.record('Reports', 'reports');

    expectAll(result, [{ workspacePath: 'reports/keep.xlsx' }]);
    expectText(result, [], ['node_modules']);
  });

  // 【補足】展開は 4 階層まで。それより深いファイルは除外し、警告を出す。
  it('warns when directory expansion hits the depth limit', async () => {
    const ws = await workspace();
    await ws.write('reports/a/b/c/d/e/too-deep.xlsx', 'deep');
    await ws.write('reports/shallow.xlsx', 'xlsx');

    const result = await ws.record('Reports', 'reports');

    expectAll(result, [{ workspacePath: 'reports/shallow.xlsx' }]);
    expectText(result, [/deeper than 4 directory levels/i]);
  });

  // ---- 【補足】ここから: ワークスペース外への脱出の拒否（セキュリティ）----
  // ../ による脱出は / 区切りでも \ 区切り（Windows 形式）でも、混在でも build の時点で拒否する。
  it('rejects a workspace-relative path that escapes the execution directory', () => {
    for (const workspacePath of [
      '../secret.txt',
      '..\\secret.txt',
      '..\\..\\secret.txt',
      'reports\\..\\..\\secret.txt',
      'reports/..\\..\\secret.txt',
    ]) {
      expectBuildThrows({ title: 'Escape', workspacePath }, /workspacePath/);
    }
  });

  // 【補足】UNC パス（\\server\share）は Windows でネットワーク共有を指す。解決しようとするだけで
  // 外部サーバーへの接続（認証情報の送信）が起きうるので、ファイルシステムに触れる前に拒否する。
  it('rejects UNC locators before resolving them', () => {
    const locators = [
      '\\\\attacker.example\\share\\report.csv',
      '\\\\?\\UNC\\attacker.example\\share\\report.csv',
      '\\??\\UNC\\attacker.example\\share\\report.csv',
      '\\\\?\\GLOBALROOT\\Device\\Mup\\attacker.example\\share\\report.csv',
    ];
    if (process.platform === 'win32') {
      locators.push('//attacker.example/share/report.csv');
    }
    for (const workspacePath of locators) {
      expectBuildThrows({ title: 'UNC', workspacePath }, /workspacePath/);
    }
  });

  it('rejects Windows drive and UNC locators on POSIX', () => {
    if (process.platform === 'win32') return;
    for (const workspacePath of [
      'C:\\tmp\\report.html',
      'C:/tmp/report.html',
      'C:tmp\\report.html',
      '\\\\server\\share\\report.html',
      '\\tmp\\report.html',
    ]) {
      expectBuildThrows({ title: 'Escape', workspacePath }, /workspacePath/);
    }
  });

  it('rejects an absolute path outside the execution directory', async () => {
    const ws = await workspace();
    const secret = await outsideSecret('record-artifact-outside-');

    expect(() =>
      ws.tool.build({ title: 'Outside', workspacePath: secret }),
    ).toThrow(/workspace/);
  });

  // 【補足】ワークスペース内のシンボリックリンクがワークスペース外を指す場合も、実パス解決後に拒否する。
  it('rejects a symlink that escapes the execution directory', async () => {
    const ws = await workspace();
    const secret = await outsideSecret('record-artifact-link-');
    await symlink(secret, path.join(ws.cwd, 'escape.csv'));

    const result = await ws.record('Escape link', 'escape.csv');

    expect(result.error?.type).toBe(ToolErrorType.PATH_NOT_IN_WORKSPACE);
    expectText(result, [], [RECORDED]);
  });

  // Rows: title, record title, workspacePath, [target, link] symlinks in order.
  // 各行: テスト名、登録時の title、workspacePath、作成するシンボリックリンクの [リンク先, リンク名] の並び（順に作る）。
  // 【補足】リンク先が UNC パスのとき、直接・中間ディレクトリ経由・2 段のリンク連鎖のいずれでも拒否されることを確認する。
  // シンボリックリンクを作れない環境（Windows の権限不足など）では catch して何もせず終える。
  it.each([
    [
      'rejects a workspace symlink whose target is a UNC path',
      'UNC link',
      'report.csv',
      [['\\\\attacker.example\\share\\report.csv', 'report.csv']],
    ],
    [
      'rejects a UNC target reached through an intermediate directory symlink',
      'UNC dir',
      'docs/q3.csv',
      [['\\\\attacker.example\\share', 'docs']],
    ],
    [
      'rejects a two-hop symlink chain that ends at a UNC path',
      'UNC chain',
      'a.csv',
      [
        ['\\\\attacker.example\\share\\x.csv', 'b.csv'],
        ['b.csv', 'a.csv'],
      ],
    ],
  ])('%s', async (_name, title, workspacePath, links) => {
    const ws = await workspace();
    try {
      for (const [target, link] of links) {
        await symlink(target, path.join(ws.cwd, link));
      }
    } catch {
      return;
    }

    const result = await ws.record(title, workspacePath);

    expectFailed(result, ToolErrorType.PATH_NOT_IN_WORKSPACE);
    expectText(result, [], [RECORDED]);
  });

  // ---- 【補足】ここから: パラメータ検証（build 時に例外になるもの）----
  // 旧フィールド名 path を使った場合は、正しいフィールド名 workspacePath をエラー文で案内する。
  it('names the legacy path field instead of asking for a locator', () => {
    expectBuildThrows(
      { title: 'Legacy path', path: 'report.csv' },
      /"path" is not supported.*workspacePath/,
    );
  });

  it('rejects unknown fields such as artifactType', () => {
    expectBuildThrows(
      { title: 'Unknown field', url: RES, artifactType: 'csv' },
      /additional properties/,
    );
  });

  // 【補足】storage: 'published' はクライアント側が付ける状態なので、モデルからの指定は許さない（偽装防止）。
  it('rejects published storage', () => {
    expectBuildThrows(
      {
        title: 'Forged',
        storage: 'published',
        url: 'https://example.com/artifact',
      },
      /allowed values/,
    );
  });

  it('requires exactly one locator', () => {
    expectBuildThrows(
      {
        title: 'Ambiguous',
        workspacePath: 'report.html',
        url: 'https://example.com/report',
      },
      /exactly one/,
    );
  });

  it('rejects unsafe urls before reporting success', () => {
    expectBuildThrows(
      { title: 'Credentials', url: 'https://user:pass@example.com/resource' },
      /credentials/,
    );
    expectBuildThrows(
      { title: 'FTP', url: 'ftp://example.com/resource' },
      /http or https/,
    );
  });

  it('rejects path-like managed ids before reporting success', () => {
    for (const managedId of ['../secret', 'folder/item', 'folder\\item']) {
      expectBuildThrows(
        { title: 'Managed path', managedId },
        /opaque managed resource id/,
      );
    }
  });

  it('rejects storage values that do not match the locator', () => {
    expectBuildThrows(
      {
        title: 'Workspace mismatch',
        storage: 'external_url',
        workspacePath: 'report.html',
      },
      /storage.*workspace/,
    );
  });

  // 【補足】デーモン側のストアが捨ててしまう metadata（4096 バイト超、NaN/Infinity など JSON で表せない値）は、
  // 登録成功を装わずに事前に拒否する。
  it('rejects artifact metadata that the daemon store would drop', () => {
    expectBuildThrows(
      {
        title: 'Huge metadata',
        url: RES,
        metadata: { value: 'x'.repeat(4096) },
      },
      /metadata/,
    );
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expectBuildThrows(
        { title: 'Non-finite metadata', url: RES, metadata: { value } },
        /metadata/,
      );
    }
  });

  it('rejects invalid artifact sizes before reporting success', () => {
    for (const sizeBytes of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expectBuildThrows(
        { title: 'Sized artifact', url: RES, sizeBytes },
        /sizeBytes/,
      );
    }
  });

  // 【補足】成果物の title/description などはクライアント UI（ブラウザ）に表示されるため、
  // <script>、<style>、HTML 実体参照で隠したタグ、data: URL（JS/SVG）などの XSS につながる文字列を拒否する。
  it('rejects unsafe display markup before reporting success', () => {
    for (const params of [
      { title: '<script>alert(1)</script>', url: RES },
      {
        title: 'External style',
        description: '<style>body{display:none}</style>',
        url: RES,
      },
      { title: 'Entity payload', description: '&#x3c;script&#x3e;', url: RES },
      {
        title: 'Script data url',
        description: 'data:text/javascript,alert(1)',
        url: RES,
      },
      {
        title: 'SVG data url',
        description: 'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+',
        url: RES,
      },
      { title: 'HTML mime', mimeType: 'text/html<script>', url: RES },
      {
        title: 'Workspace payload',
        workspacePath: '<img src=x onerror=alert(1)>.html',
      },
      { title: 'Managed payload', managedId: '<script>alert(1)</script>' },
    ]) {
      expectBuildThrows(params, /unsafe markup/);
    }
    expectBuildThrows(
      {
        title: 'Metadata key',
        url: RES,
        metadata: { '<script>': 'unsafe key' },
      },
      /metadata/,
    );
    expectBuildThrows(
      {
        title: 'Metadata value',
        url: RES,
        metadata: { preview: 'data:text/javascript,alert(1)' },
      },
      /metadata/,
    );
  });

  // 【補足】onerror= のようなイベントハンドラー属性の検出が、'conversation=' のような普通の単語を誤検知しないこと。
  it('allows benign words ending with on before equals signs', () => {
    expect(() =>
      makeTool().build({
        title: 'conversation=value',
        description: 'configuration=value',
        url: RES,
      }),
    ).not.toThrow();
  });

  // 【補足】表示を偽装できる Unicode 制御文字（RLO \u202e、行区切り \u2028、方向分離 \u2066、ゼロ幅空白 \u200b）を拒否する。
  it('rejects Unicode control characters before reporting success', () => {
    for (const title of [
      'Hidden\u202eTitle',
      'safe\u2028evil',
      'safe\u2066evil',
    ]) {
      expectBuildThrows({ title, url: RES }, /control characters/);
    }
    expectBuildThrows(
      {
        title: 'Metadata key',
        url: RES,
        metadata: { 'preview\u200b': 'hidden' },
      },
      /metadata/,
    );
  });

  it('accepts line whitespace in descriptions but not titles', async () => {
    const description = 'Line one\nLine two\tindented\r\nLine three';
    await expect(
      run({ title: 'Multiline report', description, url: RES }),
    ).resolves.toMatchObject({ artifacts: [{ description }] });

    expectBuildThrows({ title: 'Bad\nTitle', url: RES }, /control characters/);
  });

  it('threads custom worktree.root for linked worktrees without widening standalone repos (R1-6/R1-16)', async () => {
    const base = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'qwen-rec-custom-wt-')),
    );
    try {
      // Case 1: standalone repo at `<base>/worktrees/my-repo` with
      // `worktree.root: "worktrees"` must NOT widen its bound root to `<base>`.
      // ケース 1: `<base>/worktrees/my-repo` にある独立したリポジトリは、`worktree.root: "worktrees"` が
      // 設定されていても、結び付くルートを `<base>` まで広げてはならない。
      // 【補足】広げてしまうと、兄弟ディレクトリの sibling-secret.md まで登録できてしまう。
      const standalone = path.join(base, 'worktrees', 'my-repo');
      await mkdir(path.join(standalone, '.git'), { recursive: true });
      await writeFile(path.join(standalone, 'report.md'), '# report\n');
      await writeFile(path.join(base, 'sibling-secret.md'), 'secret\n');

      const standaloneTool = new RecordArtifactTool(
        makeFakeConfig({
          targetDir: standalone,
          cwd: standalone,
          worktree: { root: 'worktrees' },
        }),
      );
      const insideRes = await run(
        { title: 'Standalone report', workspacePath: 'report.md' },
        standaloneTool,
      );
      expect(insideRes.error).toBeUndefined();
      expect(insideRes.artifacts?.[0]?.workspacePath).toBe('report.md');

      expect(() =>
        standaloneTool.build({
          title: 'Parent escape',
          workspacePath: path.join(base, 'sibling-secret.md'),
        }),
      ).toThrow();

      // Case 2: real linked worktree under `<repo>/.worktrees/my-slug` strips
      // to `<repo>` and allows recording files despite the dot-prefixed root.
      // ケース 2: `<repo>/.worktrees/my-slug` にある本物のリンク済みワークツリーは `<repo>` まで遡り、
      // ルート名がドットで始まっていてもファイルを記録できる。
      // 【補足】本物のワークツリーは .git が「gitdir: ...」を書いたファイルになっている点で独立リポジトリと区別される。
      const repo = path.join(base, 'repo');
      const wt = path.join(repo, '.worktrees', 'my-slug');
      await mkdir(path.join(repo, '.git'), { recursive: true });
      await mkdir(wt, { recursive: true });
      await writeFile(
        path.join(wt, '.git'),
        `gitdir: ${path.join(repo, '.git', 'worktrees', 'my-slug')}\n`,
      );
      await writeFile(path.join(wt, 'report.md'), '# wt report\n');

      const wtTool = new RecordArtifactTool(
        makeFakeConfig({
          targetDir: wt,
          cwd: wt,
          worktree: { root: '.worktrees' },
        }),
      );
      const wtRes = await run(
        { title: 'Worktree report', workspacePath: 'report.md' },
        wtTool,
      );
      expect(wtRes.error).toBeUndefined();
      expect(wtRes.artifacts?.[0]?.workspacePath).toBe(
        '.worktrees/my-slug/report.md',
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
