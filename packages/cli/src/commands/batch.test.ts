/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen batch`（DashScope の Batch API を使う非同期一括実行）の
// 周辺処理を検証するテスト。対象は次の 4 つ:
//   - batch.ts の resolveEndpoint(): 認証方式とプロトコル（chat-completions か）の検証、既定 URL の補完
//   - batch.ts の prepareEndpoint(): Config を作らない経路でのプロキシ設定の適用
//   - batch-client.ts: 完了期限の検証、一覧のページング、ダウンロードの原子性、API キー送信先の制限
//   - batch.ts の listWorkflowCommand: `batch list` の EPIPE 対策
// settings 読み込み・モデル設定解決・プロキシ・標準入出力ヘルパーはモックに差し替えている。
// settings.batch を使う経路は batch-model.test.ts 側で検証している。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import {
  assertValidWindow,
  batchRequest,
  downloadRemoteFile,
  getBatchJob,
  listBatchJobs,
} from './batch-client.js';
import {
  listWorkflowCommand,
  prepareEndpoint,
  resolveEndpoint,
} from './batch.js';

// 【補足】vi.mock() のファクトリから参照するモックは vi.hoisted() で作る必要がある
// （vi.mock は import より先に巻き上げ実行されるため）。
// mockResolve は resolveCliGenerationConfig（モデル・API キー・URL の解決結果）を差し替えるもの。
const mockLoadSettings = vi.hoisted(() => vi.fn());
const mockGetAuthTypeFromEnv = vi.hoisted(() =>
  vi.fn((): AuthType | undefined => undefined),
);
const mockResolve = vi.hoisted(() => vi.fn());
const mockResolveProxy = vi.hoisted(() => vi.fn());
const mockWriteStderrLine = vi.hoisted(() => vi.fn());
const mockIgnoreBrokenPipe = vi.hoisted(() => vi.fn());

vi.mock('../config/settings.js', () => ({ loadSettings: mockLoadSettings }));
vi.mock('../utils/modelConfigUtils.js', () => ({
  getAuthTypeFromEnv: mockGetAuthTypeFromEnv,
  resolveCliGenerationConfig: mockResolve,
}));
vi.mock('./channel/proxy.js', () => ({ resolveProxy: mockResolveProxy }));
vi.mock('../utils/stdioHelpers.js', () => ({
  ignoreBrokenPipe: mockIgnoreBrokenPipe,
  writeStderrLine: mockWriteStderrLine,
  writeStdoutLine: vi.fn(),
}));

// 【補足】batch-client の各関数に渡す解決済みエンドポイント（BatchEndpoint）のダミー。
const ep = { apiKey: 'k', baseUrl: 'https://x/v1', model: 'qwen-plus' };

describe('resolveEndpoint', () => {
  // 【補足】Qwen OAuth など API キー方式以外の認証では Batch API を使えないため拒否すること。
  it('rejects non-openai auth types', () => {
    mockLoadSettings.mockReturnValue({
      merged: { security: { auth: { selectedType: AuthType.QWEN_OAUTH } } },
    });
    expect(() => resolveEndpoint({})).toThrow(/auth type "openai"/);
  });

  // 【補足】解決後の baseUrl が空なら DashScope の OpenAI 互換 URL を既定値として使い、
  // 末尾のスラッシュは除去すること（後で `/batches` などを連結するため二重スラッシュを避ける）。
  it('falls back to the DashScope base URL and strips trailing slashes', () => {
    mockLoadSettings.mockReturnValue({
      merged: { security: { auth: { selectedType: AuthType.USE_OPENAI } } },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
    expect(resolveEndpoint({}).baseUrl).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: 'https://h/v1/',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
    expect(resolveEndpoint({}).baseUrl).toBe('https://h/v1');
  });

  it('rejects a model that resolves onto the Responses wire', () => {
    // The resolver can flip the protocol: a model pinned to
    // `wireApi: "responses"` turns an `openai` startup into
    // `openai-responses`, which has no Batch API. Refusing the selected type
    // alone would upload a body the provider rejects per line, hours later.
    // 指定内容を解決する際にプロトコルが切り替わる場合がある。
    // wireApi: "responses" のモデルは openai で起動しても Batch API のない openai-responses になる。
    // 選択時の種類だけで判定するとアップロードに成功しても、数時間後にプロバイダーが全行を拒否する。
    mockLoadSettings.mockReturnValue({
      merged: { security: { auth: { selectedType: AuthType.USE_OPENAI } } },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'qwen-plus',
      authType: AuthType.USE_OPENAI_RESPONSES,
    });
    expect(() => resolveEndpoint({})).toThrow(
      /"qwen-plus" resolves to auth type "openai-responses"/,
    );
  });

  // 【補足】settings に認証方式が無く、環境変数（OPENAI_WIRE_API=responses 等）から
  // openai-responses と推定された場合も、プロトコル不一致のエラー文で拒否されること。
  // mockReturnValueOnce は次の 1 回の呼び出しだけ戻り値を差し替える。
  it('reports the wire-protocol refusal when env infers USE_OPENAI_RESPONSES', () => {
    mockLoadSettings.mockReturnValue({ merged: {} });
    mockGetAuthTypeFromEnv.mockReturnValueOnce(AuthType.USE_OPENAI_RESPONSES);
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'qwen3.8-omni-flash',
      authType: AuthType.USE_OPENAI_RESPONSES,
    });
    expect(() =>
      resolveEndpoint({
        OPENAI_API_KEY: 'k',
        OPENAI_MODEL: 'qwen3.8-omni-flash',
        OPENAI_WIRE_API: 'responses',
      }),
    ).toThrow(
      /chat-completions wire; "qwen3\.8-omni-flash" resolves to auth type "openai-responses"/,
    );
  });

  // 【補足】設定解決時の警告は標準エラーに出すこと（標準出力は結果用で、パイプ先を汚さないため）。
  it('surfaces resolver warnings on stderr, not stdout', () => {
    mockLoadSettings.mockReturnValue({
      merged: { security: { auth: { selectedType: AuthType.USE_OPENAI } } },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'm',
      authType: AuthType.USE_OPENAI,
      warnings: ['model m is not served by the resolved provider'],
    });
    resolveEndpoint({});
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('model m is not served'),
    );
  });
});

describe('prepareEndpoint', () => {
  // 【補足】settings.proxy が resolveProxy() に渡され、その後エンドポイントが解決されること。
  it('installs the proxy dispatcher from settings before resolving', async () => {
    // This command path never builds a Config, so without this the global
    // fetch ignores HTTPS_PROXY/settings.proxy and dials out directly.
    // このコマンド経路は Config を構築しないので、これがなければグローバルの fetch は HTTPS_PROXY や settings.proxy を無視して直接接続する。
    mockLoadSettings.mockReturnValue({
      merged: {
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
        proxy: 'http://proxy.internal:8080',
      },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
    const resolved = await prepareEndpoint({});
    expect(mockResolveProxy).toHaveBeenCalledWith(
      undefined,
      'http://proxy.internal:8080',
    );
    expect(resolved.apiKey).toBe('k');
  });

  // 【補足】--proxy フラグの値が第 1 引数（最優先）、settings.proxy が第 2 引数として渡ること。
  it('ranks the --proxy flag above settings, as the rest of the CLI does', async () => {
    // `--proxy` is a top-level global option and the highest-priority proxy
    // source everywhere else; dropping it here would send every upload,
    // create, poll and download of a paid job around the proxy the operator
    // explicitly named.
    // --proxy は CLI 全体のオプションで、他の経路でも最優先。
    // ここで落とすと、有料ジョブのアップロード、作成、状態確認、ダウンロードのすべてが運用者の明示したプロキシを通らなくなる。
    mockLoadSettings.mockReturnValue({
      merged: {
        security: { auth: { selectedType: AuthType.USE_OPENAI } },
        proxy: 'http://proxy.internal:8080',
      },
    });
    mockResolve.mockReturnValue({
      apiKey: 'k',
      baseUrl: '',
      model: 'm',
      authType: AuthType.USE_OPENAI,
    });
    await prepareEndpoint({}, { proxy: 'http://jump-host:1080' });
    expect(mockResolveProxy).toHaveBeenCalledWith(
      'http://jump-host:1080',
      'http://proxy.internal:8080',
    );
  });
});

describe('batch-client', () => {
  let dir: string;
  const fetchMock = vi.fn();

  // 【補足】各テストで一時ディレクトリを作り、グローバルの fetch を vi.stubGlobal でモックに置き換える。
  // afterEach で元に戻し、一時ディレクトリを削除する。
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-batch-'));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】完了期限（completion window）は 24h〜14d の範囲で「数値＋h/d」の形式のみ受け付けること。
  it('refuses a completion window the provider does not offer', () => {
    expect(() => assertValidWindow('12h')).toThrow('between 24h and 14d');
    expect(() => assertValidWindow('15d')).toThrow('between 24h and 14d');
    expect(() => assertValidWindow('soon')).toThrow(
      'a number followed by h or d',
    );
    expect(() => assertValidWindow('24h')).not.toThrow();
    expect(() => assertValidWindow('14d')).not.toThrow();
  });

  // 【補足】一覧 API が has_more: true を返す間、直前ページ最後の ID を after に指定して
  // 次ページを取得し、全ページを連結して返すこと（カーソル方式のページング）。
  it('pages through the batch list with the last id as the cursor', async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: [{ id: 'b1' }, { id: 'b2' }],
            has_more: true,
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [{ id: 'b3' }], has_more: false })),
      );
    const jobs = await listBatchJobs(ep, 2);
    expect(jobs.map((job) => job.id)).toEqual(['b1', 'b2', 'b3']);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://x/v1/batches?limit=2',
      'https://x/v1/batches?limit=2&after=b2',
    ]);
  });

  // 【補足】ダウンロード中にストリームがエラーで途切れた場合、保存先ファイルも一時ファイル
  // （.part）も残さないこと。downloadRemoteFile は .part に書いてから rename する方式で、
  // 中途半端な結果ファイルを「完了済み」と誤認させないための検証。
  it('leaves nothing under the final name when a download is cut short', async () => {
    // A truncated body written straight to the target looks complete: its
    // last line is still valid JSON, so a short paid result reads as whole.
    // 不完全な本文でも保存先に直接書くと、最終行が有効な JSON のままのことがあるため、欠けた課金済みの結果が完全に見えてしまう。
    fetchMock.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"custom_id":"0"}\n'));
            controller.error(new Error('terminated'));
          },
        }),
        { status: 200 },
      ),
    );

    const target = path.join(dir, 'output.jsonl');
    await expect(downloadRemoteFile(ep, 'out', target)).rejects.toThrow(
      'terminated',
    );
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(`${target}.part`)).toBe(false);
  });

  // 【補足】`../` を含む ID によるパストラバーサルを拒否し、fetch 自体を呼ばないこと（セキュリティ）。
  it('refuses an id that would move a status query off /batches', async () => {
    // Ids come from a task ledger or a provider response and sit in the URL
    // next to the API key; `../../x` would otherwise reach GET /x with it.
    // ID はタスク台帳やプロバイダーの応答に由来し、API キーを伴う URL に入る。
    // 指定された範囲の外の GET へキーを送らないことを確かめる。
    await expect(getBatchJob(ep, '../../escaped-namespace')).rejects.toThrow(
      /outside the Batch API paths/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】batchRequest() の許可ルート（batch-client.ts の BATCH_ROUTE 正規表現）の検証。
  // 前半: 許可外の形（パストラバーサル、余分な階層、/models）は送信前に拒否。
  // 後半: このクライアントが実際に使う 6 種類の正規の形はすべて送信されること。
  it('never sends the API key outside the Batch API paths', async () => {
    for (const route of [
      '/batches/../../escaped/cancel',
      '/files/a/b/content',
      '/models',
      '/batches/batch-1/../../x',
    ]) {
      await expect(batchRequest(ep, route)).rejects.toThrow(
        /outside the Batch API paths/,
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    for (const route of [
      '/files',
      '/batches',
      '/batches?limit=100&after=batch_abc-1',
      '/batches/batch_abc/cancel',
      '/files/file-batch.1/content',
      '/files/file-1',
    ]) {
      await batchRequest(ep, route);
    }
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
});

describe('batch list command', () => {
  let home: string;
  let savedHome: string | undefined;

  // 【補足】QWEN_BATCH_HOME（タスク台帳の保存先）を一時ディレクトリに向け、実ユーザーの
  // 記録に触れないようにする。afterEach で元の環境変数を復元する。
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-list-'));
    savedHome = process.env['QWEN_BATCH_HOME'];
    process.env['QWEN_BATCH_HOME'] = home;
    mockIgnoreBrokenPipe.mockClear();
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env['QWEN_BATCH_HOME'];
    else process.env['QWEN_BATCH_HOME'] = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  // 【補足】`batch list` のハンドラーが ignoreBrokenPipe()（EPIPE を無視するエラーリスナーの登録）を
  // ちょうど 1 回呼ぶこと。handler は yargs の型では引数ありだが、ここでは引数なしで直接呼んでいる。
  it('installs the broken-pipe guard before the listing is written', async () => {
    // An unreadable record makes `batch list` write to stderr for the first
    // time, so `batch list 2>&1 | head -1` used to exit 1 on a listing that
    // had already succeeded: the reader leaves, EPIPE lands on a stream with
    // no error listener, and the process dies after the work is done.
    // 読み取れない記録があると batch list は標準エラーにも出力する。
    // 以前の batch list 2>&1 | head -1 では一覧取得が成功していても、読み手が先に閉じてエラーリスナーのないストリームに EPIPE が届き、処理後に終了コード1になっていた。
    await (listWorkflowCommand.handler as () => Promise<void>)();

    expect(mockIgnoreBrokenPipe).toHaveBeenCalledTimes(1);
  });
});
