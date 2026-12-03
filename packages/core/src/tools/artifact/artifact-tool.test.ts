/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../../config/config.js';
import { StandardFileSystemService } from '../../services/fileSystemService.js';
import { ToolErrorType } from '../tool-error.js';
import { ArtifactTool, type UrlOpener } from './artifact-tool.js';
import { LocalPublisher } from './local-publisher.js';
import { MAX_ARTIFACT_BYTES } from './html.js';
import { readArtifactSnapshot } from './artifact-snapshots.js';
import type { ArtifactPublisher, ArtifactPublisherKind } from './publisher.js';

// 【補足】このファイルの役割: artifact-tool.ts（LLM が書いた HTML フラグメントを完全な HTML に包み、
// ArtifactPublisher で公開し、必要ならブラウザで開くツール）のテスト。
// 公開先は既定で本物の LocalPublisher（一時ディレクトリへの書き出し）を使い、ブラウザ起動（UrlOpener）は
// openSpy でモックして「開こうとしたか」だけを確認する。Config も必要なメソッドだけを持つ偽オブジェクト。
// 主な検証観点: 公開・ラップ・スナップショット保存、同じソースの再公開、キャンセル時の後始末、
// 入力検証（外部参照・完全文書・サイズ）、自動オープン設定、確認ダイアログの文言、エラー種別。

// 【補足】中断（abort）されないシグナル。キャンセルを扱わないテストで使う既定値。
const signal = new AbortController().signal;

// 【補足】常に成功する公開先のスタブ。kind（'oss' / 'host' 等）だけ変えて確認文言の違いを検証するのに使う。
const stubPublisher = (kind: ArtifactPublisherKind): ArtifactPublisher => ({
  kind,
  publish: async () => ({ id: 'x', url: 'https://h/x' }),
});

// 【補足】publish() で必ず指定のエラーを投げる公開先。失敗時・キャンセル時の扱いを検証するのに使う。
const failingPublisher = (err: unknown): ArtifactPublisher => ({
  kind: 'oss',
  publish: async () => {
    throw err;
  },
});

describe('ArtifactTool', () => {
  let workdir: string;
  let outDir: string;
  let openSpy: ReturnType<typeof vi.fn>;
  let tool: ArtifactTool;

  // 【補足】ArtifactTool が使う Config のメソッドだけを実装した偽 Config。
  // `as unknown as Config` は、型が合わないオブジェクトを強制的に Config として扱う二段キャスト
  // （テストで必要な部分だけ実装するための常套手段）。スナップショット保存は有効、
  // 自動オープンは環境変数 QWEN_ARTIFACT_NO_AUTO_OPEN が '1' でなければ有効。
  const makeConfig = (): Config =>
    ({
      getFileSystemService: () => new StandardFileSystemService(),
      getTargetDir: () => workdir,
      isArtifactSnapshotsEnabled: () => true,
      getSessionId: () => 'artifact-session',
      storage: {
        getRuntimeBaseDir: () => path.join(outDir, 'runtime'),
      },
      shouldAutoOpenArtifact: () =>
        process.env['QWEN_ARTIFACT_NO_AUTO_OPEN'] !== '1',
    }) as unknown as Config;

  // 【補足】overrides で Config の一部メソッドを差し替えたツールを作る。公開先は既定で LocalPublisher。
  const makeTool = (
    overrides: Record<string, unknown> = {},
    publisher: ArtifactPublisher = new LocalPublisher(outDir),
  ) =>
    new ArtifactTool(
      { ...makeConfig(), ...overrides } as unknown as Config,
      publisher,
      openSpy as unknown as UrlOpener,
    );

  // 【補足】作業ディレクトリに HTML フラグメントを書き込みパスを返す。run は build()→execute() で
  // ツールを 1 回実行し、publish はその 2 つを続けて行うショートカット。
  // build() はパラメータ検証して呼び出しオブジェクト（invocation）を作り、execute() が実処理を行う。
  const writeFragment = async (name: string, content: string) => {
    const p = path.join(workdir, name);
    await fs.writeFile(p, content, 'utf8');
    return p;
  };

  const run = (file: string, t = tool, sig = signal) =>
    t.build({ file_path: file }).execute(sig);

  const publish = async (name: string, content: string, t = tool) =>
    run(await writeFragment(name, content), t);

  beforeEach(async () => {
    workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-art-src-'));
    outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-art-out-'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(outDir, 'runtime'));
    openSpy = vi.fn(async () => {});
    tool = makeTool();
  });

  afterEach(async () => {
    await fs.rm(workdir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
    delete process.env['QWEN_ARTIFACT_NO_AUTO_OPEN'];
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // 【補足】ツール説明文（LLM に渡される description）の検証。ブラウザで開くかは設定次第だと書かれていること、
  // HTML の場合は record_artifact ではなくこのツールを使うよう LLM に促していることを確認する。
  it('describes browser opening as settings-dependent', () => {
    expect(tool.description).toContain('depending on settings');
    expect(tool.description).not.toContain('and opens it in the browser');
  });

  it('prefers itself over record_artifact for published HTML', () => {
    expect(tool.description).toContain(
      'Use this, not record_artifact, for HTML.',
    );
  });

  // 【補足】正常系の全体像。結果に次が含まれることを確認する:
  //   - LLM 向けメッセージ（llmContent）に公開済みと file:// URL
  //   - ブラウザを 1 回開いたこと
  //   - artifacts[0]: 公開版（URL・管理 ID・本文の SHA-256 付き）
  //   - artifacts[1]: 過去版表示用スナップショット（web_preview_snapshot。publishedUrl が [0] の URL と一致）
  //   - 公開ファイルが <!doctype html> で始まり、<title> と元のフラグメントを含む完全な HTML であること
  it('publishes a fragment, wraps it, and opens the url', async () => {
    const file = await writeFragment('page.html', '<h1>Report</h1>');
    const res = await tool
      .build({ file_path: file, title: 'My Report' })
      .execute(signal);

    expect(res.error).toBeUndefined();
    expect(res.llmContent).toMatch(/Published artifact/);
    expect(res.llmContent).toMatch(/file:\/\//);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(res.artifacts).toMatchObject([
      {
        kind: 'html',
        storage: 'published',
        title: 'My Report',
        mimeType: 'text/html',
      },
      {
        kind: 'html',
        storage: 'published',
        title: 'My Report',
        metadata: { artifactType: 'web_preview_snapshot' },
      },
    ]);
    expect(res.artifacts?.[0]?.url).toMatch(/^file:\/\//);
    expect(res.artifacts?.[0]?.managedId).toBeTruthy();
    expect(res.artifacts?.[0]?.metadata?.['qwen.published.sha256']).toMatch(
      /^[0-9a-f]{64}$/,
    );

    expect(res.artifacts?.[1]?.metadata?.['publishedUrl']).toBe(
      res.artifacts?.[0]?.url,
    );
    const published = res.resultFilePaths?.[0];
    expect(published).toBeTruthy();
    const html = await fs.readFile(published!, 'utf8');
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain('<title>My Report</title>');
    expect(html).toContain('<h1>Report</h1>');
  });

  // 【補足】同じソースファイルを更新して再公開すると、同じ公開ファイル（URL）が上書きされること。
  // 一方でスナップショットは版ごとに別 ID で保存され、ソースと公開ファイルを削除した後でも
  // v1・v2 の両方を読み出せること（セッション履歴から過去の版を表示するため）を確認する。
  it('redeploys the same source path to the same url', async () => {
    const file = await writeFragment('dash.html', '<p>v1</p>');
    const first = await run(file);

    await fs.writeFile(file, '<p>v2</p>', 'utf8');
    const second = await run(file);

    // Same source path → same published file (redeploy in place).
    // 同じソースパス → 同じ公開ファイル（その場で再デプロイ）。
    expect(second.resultFilePaths?.[0]).toBe(first.resultFilePaths?.[0]);

    const html = await fs.readFile(second.resultFilePaths![0], 'utf8');
    expect(html).toContain('<p>v2</p>');
    expect(html).not.toContain('<p>v1</p>');
    expect(second.artifacts?.[0]?.metadata?.['qwen.published.sha256']).not.toBe(
      first.artifacts?.[0]?.metadata?.['qwen.published.sha256'],
    );
    const firstSnapshot = first.artifacts![1]!;
    const secondSnapshot = second.artifacts![1]!;
    expect(firstSnapshot.managedId).not.toBe(secondSnapshot.managedId);
    await fs.unlink(file);
    await fs.unlink(second.resultFilePaths![0]);
    const runtime = path.join(outDir, 'runtime');
    await expect(
      readArtifactSnapshot(firstSnapshot, runtime),
    ).resolves.toContain('<p>v1</p>');
    await expect(
      readArtifactSnapshot(secondSnapshot, runtime),
    ).resolves.toContain('<p>v2</p>');
  });

  // 【補足】スナップショット機能が無効な場合は、5 回公開しても artifacts は公開版 1 件のみ、
  // URL は常に同じで、snapshots ディレクトリ自体が作られないこと（ディスクに履歴が溜まらないこと）。
  it('does not accumulate historical files without a managed artifact store', async () => {
    tool = makeTool({ isArtifactSnapshotsEnabled: () => false });
    const file = await writeFragment('page.html', '<h1>Report</h1>');
    const urls = new Set<string | undefined>();
    for (let i = 0; i < 5; i++) {
      const result = await run(file);
      expect(result.error).toBeUndefined();
      expect(result.artifacts).toHaveLength(1);
      expect(result.llmContent).not.toContain('saved');
      urls.add(result.artifacts![0]!.url);
    }
    expect(urls.size).toBe(1);
    await expect(
      fs.stat(path.join(outDir, 'runtime', 'artifacts', 'snapshots')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】キャンセル（AbortController.abort()）のタイミングを 2 通り再現する:
  //   - 'after publication': 公開成功後、ブラウザを開く処理（openSpy）の中で中断
  //   - 'during snapshot write': fs.writeFile をスパイし、スナップショットの index.html を書いた直後に中断
  // どちらでも、公開自体は済んでいるので結果は「公開済み」でエラーなし、ただし artifacts は返さず、
  // 今回作ったスナップショットだけを削除し、以前の公開で作ったスナップショットは残ることを確認する。
  it.each(['after publication', 'during snapshot write'])(
    'reclaims only the new snapshot when cancelled %s',
    async (abortPoint) => {
      const earlier = await publish('earlier.html', '<p>Earlier</p>');
      const priorSnapshot = earlier.artifacts![1]!;
      const runtime = path.join(outDir, 'runtime');
      const root = path.join(runtime, 'artifacts', 'snapshots');
      const beforeDirectories = await fs.readdir(root);
      const beforeHtml = await readArtifactSnapshot(priorSnapshot, runtime);
      const file = await writeFragment('cancel.html', '<p>Published</p>');
      const controller = new AbortController();
      if (abortPoint === 'after publication') {
        openSpy.mockImplementationOnce(async () => controller.abort());
      } else {
        const writeFile = fs.writeFile;
        vi.spyOn(fs, 'writeFile').mockImplementation(
          async (file, data, options) => {
            await writeFile(file, data, options);
            if (
              String(file).startsWith(root + path.sep) &&
              path.basename(String(file)) === 'index.html'
            ) {
              controller.abort();
            }
          },
        );
      }

      const result = await run(file, tool, controller.signal);

      expect(controller.signal.aborted).toBe(true);
      expect(result.artifacts).toBeUndefined();
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Published artifact');
      expect(result.llmContent).not.toContain(
        'Artifact publishing was cancelled',
      );
      expect(await fs.readFile(result.resultFilePaths![0], 'utf8')).toContain(
        '<p>Published</p>',
      );
      expect(await fs.readdir(root)).toEqual(beforeDirectories);
      await expect(readArtifactSnapshot(priorSnapshot, runtime)).resolves.toBe(
        beforeHtml,
      );
    },
  );

  // 【補足】ランタイムディレクトリのパスに通常ファイルを置いてスナップショット保存を失敗させる。
  // 公開は成功しているのでツール全体はエラーにせず、LLM 向けメッセージに
  // 「過去版を保存できなかった」旨を含め、artifacts は公開版 1 件だけ返すことを確認する。
  it('reports a saved-version failure even when latest publication succeeded', async () => {
    const file = await writeFragment('page.html', '<p>Published</p>');
    await fs.writeFile(path.join(outDir, 'runtime'), 'not a directory');
    const result = await run(file);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain(
      'historical version could not be saved',
    );
    expect(result.artifacts).toHaveLength(1);
    expect(await fs.readFile(result.resultFilePaths![0], 'utf8')).toContain(
      '<p>Published</p>',
    );
    expect(result.llmContent).toContain('Published artifact');
  });

  // 【補足】外部 URL のスクリプト読み込みを含むフラグメントは「自己完結していない」として拒否し、
  // 公開もブラウザ起動もせず、出力ディレクトリが空のままであること。
  // 公開先（OSS 等）で外部リソースに依存すると表示が壊れたり、外部への情報送信の経路になるため。
  it('rejects a fragment with external references and does not publish', async () => {
    const res = await publish(
      'bad.html',
      '<script src="https://cdn.example.com/x.js"></script>',
    );

    expect(res.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(res.llmContent).toMatch(/self-contained/i);
    expect(openSpy).not.toHaveBeenCalled();
    await expect(fs.readdir(outDir)).resolves.toEqual([]);
  });

  // 【補足】ツールは body 部分だけのフラグメントを受け取り自分で <html> に包む設計なので、
  // <!doctype>/<html> を含む完全な文書は拒否する。
  it('rejects a full-document fragment', async () => {
    const res = await publish(
      'full.html',
      '<!doctype html><html><body><p>x</p></body></html>',
    );
    expect(res.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(res.llmContent).toMatch(/full-document/i);
  });

  it('returns FILE_NOT_FOUND for a missing source file', async () => {
    const res = await run(path.join(workdir, 'nope.html'));
    expect(res.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
  });

  // 【補足】ファイル読み込み（FileSystemService.readTextFile）に中断シグナルとサイズ上限が
  // 渡されることを確認する。巨大ファイルの読み込み中でもユーザーのキャンセルが効くようにするため。
  it('forwards cancellation signals to source file reads', async () => {
    const file = path.join(workdir, 'page.html');
    const controller = new AbortController();
    const readTextFile = vi.fn(async () => ({ content: '<p>x</p>' }));
    const signalAwareTool = makeTool(
      { getFileSystemService: () => ({ readTextFile }) },
      stubPublisher('oss'),
    );

    await run(file, signalAwareTool, controller.signal);

    expect(readTextFile).toHaveBeenCalledWith({
      path: file,
      maxOutputBytes: MAX_ARTIFACT_BYTES,
      signal: controller.signal,
    });
  });

  // 【補足】公開先が例外を投げたら EXECUTION_FAILED とし、原因（network timeout）を LLM に伝え、ブラウザは開かない。
  it('returns EXECUTION_FAILED when the publisher throws', async () => {
    const failingTool = makeTool(
      {},
      failingPublisher(new Error('network timeout')),
    );
    const res = await publish('page.html', '<p>x</p>', failingTool);

    expect(res.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(res.llmContent).toContain('network timeout');
    expect(openSpy).not.toHaveBeenCalled();
  });

  // 【補足】サイズ上限は 2 段階でチェックされる:
  //   (1) ソースのフラグメント自体が上限を超えたら FILE_TOO_LARGE（"source exceeds"）
  //   (2) ソースは上限内でも、HTML テンプレートで包んだ後に上限を超えたら FILE_TOO_LARGE（"Artifact is too large"）
  it('rejects source fragments that exceed the artifact byte budget', async () => {
    const big = '<p>' + 'a'.repeat(MAX_ARTIFACT_BYTES) + '</p>';
    const res = await publish('big.html', big);
    expect(res.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
    expect(res.error?.message).toContain('source exceeds');
    expect(res.error?.message).toContain(`${MAX_ARTIFACT_BYTES} byte limit`);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('enforces the published artifact size cap', async () => {
    const almostTooBig = 'a'.repeat(MAX_ARTIFACT_BYTES - 1);
    const res = await publish('wrapped-big.html', almostTooBig);
    expect(res.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
    expect(res.error?.message).toContain('Artifact is too large');
    expect(openSpy).not.toHaveBeenCalled();
  });

  // 【補足】自動でブラウザを開かない条件 2 種（環境変数・設定）の検証。CI やリモート環境で
  // ブラウザ起動を抑止するために使われる。
  it('skips auto-open when QWEN_ARTIFACT_NO_AUTO_OPEN=1', async () => {
    process.env['QWEN_ARTIFACT_NO_AUTO_OPEN'] = '1';
    const res = await publish('p.html', '<p>x</p>');
    expect(res.error).toBeUndefined();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('skips auto-open when disabled by settings', async () => {
    const noAutoOpenTool = makeTool({ shouldAutoOpenArtifact: () => false });
    const res = await publish('p.html', '<p>x</p>', noAutoOpenTool);

    expect(res.error).toBeUndefined();
    expect(openSpy).not.toHaveBeenCalled();
  });

  // 【補足】ツール実行前にユーザーへ出す確認ダイアログ（confirmation details）の文言検証。
  // 自動オープン無効時は「ブラウザで開く」と書かないこと（実際の動作と表示を一致させるため）。
  // if (details.type !== 'info') の throw は、ユニオン型を 'info' 型に絞り込む（型ガード）ためのもの。
  it('omits browser launch from confirmation when auto-open is disabled', async () => {
    const file = await writeFragment('p.html', '<p>x</p>');
    const details = await makeTool({ shouldAutoOpenArtifact: () => false })
      .build({ file_path: file })
      .getConfirmationDetails(signal);

    expect(details.type).toBe('info');
    if (details.type !== 'info') {
      throw new Error(`Unexpected confirmation type: ${details.type}`);
    }
    expect(details.prompt).toBe('Publish p.html as an interactive Artifact.');
  });

  // 【補足】shouldAutoOpenArtifact が 1 回目 true・2 回目 false を返すモックにして、
  // 確認時に決めた「開く」判断が実行時にも再利用される（設定を 2 回読まない）ことを確認する。
  // 確認ダイアログで「ブラウザで開きます」と承認させたのに、実行時に挙動が変わる食い違いを防ぐため。
  it('reuses the confirmation auto-open decision during execution', async () => {
    const shouldAutoOpenArtifact = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const consistentTool = makeTool({ shouldAutoOpenArtifact });
    const file = await writeFragment('p.html', '<p>x</p>');
    const invocation = consistentTool.build({ file_path: file });

    const details = await invocation.getConfirmationDetails(signal);
    const res = await invocation.execute(signal);

    expect(details.type).toBe('info');
    if (details.type !== 'info') {
      throw new Error(`Unexpected confirmation type: ${details.type}`);
    }
    expect(details.prompt).toContain('and open it in your browser');
    expect(res.error).toBeUndefined();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(shouldAutoOpenArtifact).toHaveBeenCalledTimes(1);
  });

  // 【補足】file_path は絶対パス必須。build()（パラメータ検証段階）で例外になることを確認する。
  it('rejects a relative file_path at build time', () => {
    expect(() => tool.build({ file_path: 'relative.html' })).toThrow(
      /absolute/i,
    );
  });

  it('derives a title from the filename when none is given', async () => {
    const res = await publish('release-notes.html', '<p>x</p>');
    const html = await fs.readFile(res.resultFilePaths![0], 'utf8');
    expect(html).toContain('<title>release-notes</title>');
  });

  // 【補足】公開先がリモート（oss / host）の場合は確認文言で「リモートにアップロードする」ことを明示し、
  // ローカルの場合は書かないこと。ユーザーが外部送信を承認できるようにするため（情報漏えい対策）。
  it('tells the user a remote backend uploads, but a local one does not', async () => {
    const file = path.join(workdir, 'p.html');
    const promptOf = async (t: ArtifactTool) =>
      (
        (await t.build({ file_path: file }).getConfirmationDetails(signal)) as {
          prompt: string;
        }
      ).prompt;
    expect(await promptOf(makeTool({}, stubPublisher('oss')))).toMatch(
      /remote host \(oss\)/i,
    );
    expect(await promptOf(makeTool({}, stubPublisher('host')))).toMatch(
      /remote host \(custom upload\)/i,
    );
    expect(await promptOf(tool)).not.toMatch(/remote/i);
  });

  // 【補足】キャンセル判定の 3 パターン: name が 'AbortError' の例外（fetch 等の中断）、
  // code が 'ABORT_ERR' の例外（Node.js の中断）、シグナルが既に中断済みのときの任意の例外。
  // いずれもエラーではなく「キャンセルされた」と報告し、ブラウザは開かないこと。
  // it.each<[string, unknown, boolean]> はジェネリクスで各行のタプル型を明示している。
  it.each<[string, unknown, boolean]>([
    [
      'reports a cancellation when the publisher aborts',
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      false,
    ],
    [
      'reports a cancellation for a Node abort error',
      Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }),
      false,
    ],
    [
      'reports a cancellation when the signal is aborted',
      new Error('network failure'),
      true,
    ],
  ])('%s', async (_title, err, preAborted) => {
    const controller = new AbortController();
    if (preAborted) controller.abort();
    const file = await writeFragment('page.html', '<p>x</p>');
    const res = await run(
      file,
      makeTool({}, failingPublisher(err)),
      controller.signal,
    );
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toMatch(/cancelled/i);
    expect(openSpy).not.toHaveBeenCalled();
  });
});
