/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_CLI_BIN, BRAND_WEBSITE_URL } from '../config/brand.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import '../test-utils/mock-undici-fetch-with-global.js';
import {
  WebFetchTool,
  type WebFetchToolParams,
  clearWebFetchCache,
} from './web-fetch.js';
import type { Config } from '../config/config.js';
import { ToolErrorType } from './tool-error.js';
import { SessionIdInvariantError } from '../utils/sessionIdInvariantError.js';
import { testProviderModel } from '../test-utils/model-resolution.js';
import { mergeModelConfig } from '../provider/model/modelConfig.js';
import type { ModelSelectContext } from '../provider/model/modelSelectContext.js';
import type { ModelStreamRequest } from '../provider/modelStreamRequest.js';
import * as configService from '../config-service/index.js';
import { runLogger } from '../utils/runLogger.js';
import { ENV_BUSINESS_SUB_TASK } from '../config/brand.js';
import {
  businessInfoContext,
  requestSetIdContext,
} from '../utils/sessionIdContext.js';

// 【補足】このファイルの役割: WebFetch ツール（tools/web-fetch.ts）の統合寄りユニットテスト。
// WebFetch は LLM が「この URL を読んで」と呼び出すツールで、処理の流れは概ね次のとおり:
//   1. URL を検証し（長さ・形式・http→https 昇格など）、リモート取得アダプター（任意）またはローカル fetch でページを取得
//      （リダイレクト処理、サイズ上限、LRU キャッシュ 15 分付き）
//   2. HTML を Turndown で Markdown に変換
//   3. 全文を一時ファイルに保存（web-fetch-source.ts の saveWebFetchSource）
//   4. モデルポリシー（リモート設定 QCS の 'webfetch_model_policy'）に従い、
//      - direct モード: 本文（最大 5 万文字）をそのまま LLM に返す
//      - summary モード: 二次モデル（secondary model, 軽量モデル）に要約させて返す
// このテストでは、ネットワーク（global fetch）・Turndown・モデル呼び出し（select / inference）をモックし、
// 一時ディレクトリには実際にファイルを書いて、上記の各分岐・エラー処理・タイムアウト・診断データを検証する。

/** Resolves to the secondary model's text; rejections surface from inference. （二次モデルの出力テキストを返すモック。reject した場合は inference 経由でエラーとして表面化する） */
// 【補足】テストごとに mockResolvedValue('summary') などで要約結果を指定する。呼び出し引数（ModelStreamRequest）を
// 検査すれば、二次モデルに送られたプロンプトの中身を確認できる。
const mockGenerateContent = vi.fn();
const secondaryModel = testProviderModel('lite');
/** Price lookup of the calling model, served by the session manager. （呼び出し元モデルの価格情報の参照。セッションのモデル管理（ModelProviderManager）が提供する） */
const mockGetModel = vi.fn();

// 【補足】HTML→Markdown 変換ライブラリ turndown をモック化。実際には変換せず 'Converted: <元の HTML>' を返すので、
// テストでは「変換処理を通ったか」を文字列で簡単に確認できる。
vi.mock('turndown', () => ({
  default: class {
    turndown(html: string) {
      return `Converted: ${html}`;
    }
  },
}));

// Mock global fetch for URL fetching
// （URL 取得に使うグローバル fetch をモックする）
// 【補足】vi.stubGlobal で globalThis.fetch を差し替え、実ネットワークへアクセスしないようにする。
const mockFetchFn = vi.fn();
vi.stubGlobal('fetch', mockFetchFn);

// 【補足】fetch が返す Response オブジェクトの簡易版を作るヘルパー。
// web-fetch.ts は body.getReader() でストリームとして少しずつ読み（サイズ上限チェックのため）、
// ここでは 1 回目の read() で全バイトを返し、2 回目で done: true を返す最小実装にしている。
function createMockResponse(opts: {
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: string;
}): Response {
  const status = opts.status ?? 200;
  const statusText = opts.statusText ?? 'OK';
  const headers = new Headers(opts.headers ?? {});
  const bodyText = opts.body ?? '';
  const bodyBytes = new TextEncoder().encode(bodyText);

  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    headers,
    body: {
      getReader: () => {
        let sent = false;
        return {
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: bodyBytes };
          },
          releaseLock: () => {},
          cancel: async () => {},
        };
      },
      cancel: async () => {},
    } as unknown as ReadableStream,
    text: () => Promise.resolve(bodyText),
  } as unknown as Response;
}

describe('WebFetchTool', () => {
  let mockConfig: Config;
  let select: Mock;
  let inference: Mock;

  let sourceRoot: string;
  // 【補足】各テストの準備:
  //   1. 全文保存先の一時ディレクトリ（sourceRoot）を作る
  //   2. モックをリセットし、既定のモデルポリシーを summary: ['selected-model']（= 要約モード）にする
  //   3. モジュール内の LRU キャッシュを空にする（前のテストの取得結果が再利用されないように）
  //   4. select（モデル選択）/ inference（推論ストリーム）をモック。inference は completed Promise で
  //      mockGenerateContent の結果をテキストブロックとして返す
  //   5. 必要最小限の Config モックを作る（getSessionId は 'session-from-user'、getModel は 'selected-model'）
  beforeEach(async () => {
    sourceRoot = await fs.mkdtemp(
      path.join(os.tmpdir(), 'webfetch-integration-'),
    );
    vi.resetAllMocks();
    vi.spyOn(configService, 'getConfigValue').mockImplementation((key) =>
      key === 'webfetch_model_policy' ? { summary: ['selected-model'] } : undefined,
    );
    clearWebFetchCache();
    select = vi.fn(
      async (
        input: ModelSelectContext & { overrideSelection?: ModelSelection },
      ) => ({
        model: input.overrideSelection?.model ?? secondaryModel,
        config: mergeModelConfig(
          { reasoning: { effort: 'low' }, sampling: { temperature: 0.2 } },
          input.overrideSelection?.config,
        ),
      }),
    );
    inference = vi.fn(async (request: ModelStreamRequest) => ({
      completed: Promise.resolve(mockGenerateContent(request)).then(
        (text: string) => ({
          blocks: [{ type: 'text', text }],
          stopReason: 'end_turn',
        }),
      ),
    }));
    mockConfig = {
      storage: { getProjectTempDir: () => sourceRoot },
      getPermissionMode: vi.fn(),
      setPermissionMode: vi.fn(),
      getProxy: vi.fn(),
      get config() {
        return this;
      },
      getModelProviderManager: () => ({
        select,
        inference,
        getModel: mockGetModel,
      }),
      getSessionId: vi.fn().mockReturnValue('session-from-user'),
      getModel: vi.fn().mockReturnValue('selected-model'),
      getRetryFetchErrors: vi.fn().mockReturnValue(false),
      getMaxAttempts: vi.fn().mockReturnValue(3),
      isInteractive: () => false,
      isContextManagementEnabled: vi.fn().mockReturnValue(false),
    } as unknown as Config;
  });

  // 【補足】偽タイマー・spy・環境変数の差し替えを元に戻し、一時ディレクトリを削除する。
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(sourceRoot, { recursive: true, force: true });
  });

  // 【補足】ツール結果（llmContent）から「Full readable source (...): <パス>」行を探し、保存ファイルのパスを取り出す。
  // 見つからなければ expect が失敗する（＝全文保存の案内が結果に含まれていることの検証も兼ねる）。
  function sourcePath(value: unknown): string {
    const match = String(value).match(
      /Full readable source \(before summary\/truncation\): (.+)/,
    );
    expect(match, 'tool result provides readable local source').not.toBeNull();
    return match![1];
  }

  // 【補足】モデルポリシーに応じて direct / summary を正しく振り分けるかを検証するグループ。
  // direct なら mockGenerateContent（二次モデル）は呼ばれず、summary なら 1 回呼ばれる。
  describe('model policy routing', () => {
    // 【補足】QCS（リモート設定サービス）にポリシーが無ければ、モデルが安価（priceFactor 0.3）でも direct になること。
    // 価格ではなく明示的なポリシーだけで判断することの確認。
    it('defaults to direct without a QCS policy even for a low-price model', async () => {
      vi.spyOn(configService, 'getConfigValue').mockReturnValue(undefined);
      mockGetModel.mockReturnValue({ priceFactor: 0.3 });
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: 'body',
          headers: { 'content-type': 'text/plain' },
        }),
      );
      mockGenerateContent.mockResolvedValue('summary');
      const result = await new WebFetchTool(mockConfig)
        .build({ url: 'https://example.com', prompt: 'read' })
        .execute(new AbortController().signal);
      expect(result.llmContent).toContain('body');
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });

    // 【補足】設定読み込み自体が例外を投げても、ツールを失敗させず direct に倒すこと。
    it('defaults to direct when reading QCS throws', async () => {
      vi.spyOn(configService, 'getConfigValue').mockImplementation((key) => {
        if (key === 'webfetch_model_policy') throw new Error('QCS unavailable');
        return undefined;
      });
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: 'body',
          headers: { 'content-type': 'text/plain' },
        }),
      );
      mockGenerateContent.mockResolvedValue('summary');
      const result = await new WebFetchTool(mockConfig)
        .build({ url: 'https://example.com', prompt: 'read' })
        .execute(new AbortController().signal);
      expect(result.llmContent).toContain('body');
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });
    // 【補足】さまざまなポリシー値と期待結果（direct=true/false）の表によるパラメータ化テスト。
    // summary モードになるのは「summary リストに現在のモデルが含まれ、direct には含まれず、形式が正しい」場合だけ。
    // 不正な形式（未知のキー、文字列でない要素、壊れた JSON 文字列、配列、null 等）はすべて安全側の direct になる。
    // JSON 文字列で渡されたポリシーもパースして解釈する（2 行目）。
    // どちらのモードでも全文ファイルは保存され、toolUseResult / returnDisplay が llmContent と一致することも確認。
    it.each([
      [{ direct: ['selected-model'] }, true],
      ['{"direct":["selected-model"],"summary":[]}', true],
      [{ summary: ['selected-model'] }, false],
      [{ direct: ['other'] }, true],
      [{ summary: ['other'] }, true],
      [{ direct: ['selected-model'], summary: ['selected-model'] }, true],
      [{ direct: ['selected-model'], summary: 'invalid' }, true],
      [{ direct: ['selected-model', 1] }, true],
      [{ 'selected-model': 'direct' }, true],
      [{}, true],
      [null, true],
      [false, true],
      ['{bad', true],
      [[], true],
      [undefined, true],
    ])('routes policy %s to direct=%s', async (policy, direct) => {
      vi.spyOn(configService, 'getConfigValue').mockReturnValue(policy);
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: '<h1>Page</h1>',
          headers: { 'content-type': 'text/html' },
        }),
      );
      mockGenerateContent.mockResolvedValue('summary');
      const result = await new WebFetchTool(mockConfig)
        .build({ url: 'https://example.com', prompt: 'find details' })
        .execute(new AbortController().signal);
      if (direct) {
        expect(result.llmContent).toContain('Converted: <h1>Page</h1>');
        expect(mockGenerateContent).not.toHaveBeenCalled();
        expect(
          await fs.readFile(sourcePath(result.llmContent), 'utf8'),
        ).toContain('Page');
      } else {
        expect(mockGenerateContent).toHaveBeenCalledOnce();
        expect(
          await fs.readFile(sourcePath(result.llmContent), 'utf8'),
        ).toContain('Page');
      }
      expect(result.toolUseResult).toMatchObject({ result: result.llmContent });
      expect(result.returnDisplay).toMatchObject({ result: result.llmContent });
    });

    // 【補足】同じモデルが direct と summary の両方にある矛盾設定では、警告ログを出して direct にすること。
    // ログ文言にモデル名を含めない（ログに余計な情報を残さない）ことも確認。
    it('logs a conflict without including the model name', async () => {
      vi.spyOn(configService, 'getConfigValue').mockReturnValue({
        direct: ['selected-model'],
        summary: ['selected-model'],
      });
      const warning = vi.spyOn(runLogger, 'warn');
      mockFetchFn.mockResolvedValue(
        createMockResponse({ body: 'body', headers: { 'content-type': 'text/plain' } }),
      );
      mockGenerateContent.mockResolvedValue('summary');
      await new WebFetchTool(mockConfig)
        .build({ url: 'https://example.com', prompt: 'read' })
        .execute(new AbortController().signal);
      expect(warning).toHaveBeenCalledWith(
        '[WebFetch] model policy conflict; using direct',
      );
    });

    // 【補足】判定に使うのはセッションのモデル（getModel）ではなく、実際にツールを呼び出したモデル
    // （executeWithContext の modelKey。サブエージェント等で異なる場合がある）であること。
    // セッションモデルとは逆の設定にしておき、modelKey 側の設定が効くことを確かめている。
    it.each([
      ['cheap', true],
      ['expensive', false],
    ])(
      'uses the calling model %s instead of the session model',
      async (modelKey, direct) => {
        vi.mocked(mockConfig.getModel).mockReturnValue(
          direct ? 'expensive' : 'cheap',
        );
        vi.spyOn(configService, 'getConfigValue').mockReturnValue({
          direct: ['cheap'],
          summary: ['expensive'],
        });
        mockFetchFn.mockResolvedValue(
          createMockResponse({
            body: 'body',
            headers: { 'content-type': 'text/plain' },
          }),
        );
        mockGenerateContent.mockResolvedValue('summary');
        const invocation = new WebFetchTool(mockConfig).build({
          url: 'https://example.com',
          prompt: 'read',
        });
        const result = await invocation.executeWithContext!({
          signal: new AbortController().signal,
          modelKey,
        });
        expect(mockGenerateContent).toHaveBeenCalledTimes(direct ? 0 : 1);
        if (direct) expect(result.llmContent).toContain('body');
        else expect(result.llmContent).toContain('summary');
      },
    );

    // 【補足】ポリシーは呼び出しごとに 1 回だけ読み、その呼び出し中は変えないこと（in-flight mode の固定）。
    // 手順: 1. 1 回目は direct で開始 → fetch 中にポリシーを summary に変更しても 1 回目は direct のまま
    //       2. 2 回目（キャッシュ利用）は新ポリシー summary で要約され、保存ファイルも作られる
    //       3. 3 回目は direct に戻る。fetch は 1 回、要約は 1 回だけ実行される
    it('keeps the in-flight mode and reads updated policy for cached content', async () => {
      const policy = vi.spyOn(configService, 'getConfigValue').mockReturnValue({
        direct: ['selected-model'],
      });
      mockFetchFn.mockImplementation(async () => {
        policy.mockReturnValue({ summary: ['selected-model'] });
        return createMockResponse({
          body: 'cached body',
          headers: { 'content-type': 'text/plain' },
        });
      });
      mockGenerateContent.mockResolvedValue('summary');
      const invocation = new WebFetchTool(mockConfig).build({
        url: 'https://example.com',
        prompt: 'read',
      });
      const signal = new AbortController().signal;
      expect((await invocation.execute(signal)).llmContent).toContain('cached body');
      expect(mockGenerateContent).not.toHaveBeenCalled();
      const summarized = await invocation.execute(signal);
      expect(await fs.readFile(sourcePath(summarized.llmContent), 'utf8')).toBe(
        'cached body',
      );
      policy.mockReturnValue({ direct: ['selected-model'] });
      expect((await invocation.execute(signal)).llmContent).toContain('cached body');
      expect(mockFetchFn).toHaveBeenCalledOnce();
      expect(mockGenerateContent).toHaveBeenCalledOnce();
    });

    // 【補足】リモート取得アダプター（WebFetchTool の第 2 引数）経由の direct モード:
    //   - LLM へ返す本文は先頭 5 万文字までに制限（超えると '[WebFetch content truncated...' が付く）
    //   - 保存ファイルには本文・リンク・画像 URL・巨大なリンクテキストまで全部入れる
    //   - 画像のバイナリデータ（data）は保存しない
    //   - 結果には Read / Grep で保存ファイルを読む案内が入る
    it.each([100, 110000])(
      'bounds direct remote preview and saves complete readable materials (body %s)',
      async (bodyLength) => {
        vi.spyOn(configService, 'getConfigValue').mockReturnValue({ direct: ['selected-model'] });
        const adapter = vi.fn().mockResolvedValue({
          content: 'x'.repeat(bodyLength),
          contentType: 'text/plain',
          links: {
            external: [
              { href: 'https://example.com/ref' },
              {
                href: 'https://example.com/oversized',
                text: 'z'.repeat(101000),
              },
            ],
          },
          media: {
            images: [
              { src: 'https://example.com/image.png', data: 'BINARY_BYTES' },
            ],
          },
        });
        const result = await new WebFetchTool(mockConfig, adapter)
          .build({ url: 'https://example.com', prompt: 'read' })
          .execute(new AbortController().signal);
        const output = String(result.llmContent);
        expect(output).toContain('Read');
        expect(output).toContain('Grep');
        const saved = await fs.readFile(sourcePath(output), 'utf8');
        expect(output.split('\n\n[WebFetch content truncated')[0]).toBe(
          saved.slice(0, 50000),
        );
        expect(saved).toContain('x'.repeat(bodyLength));
        expect(saved).toContain('https://example.com/ref');
        expect(saved).toContain('https://example.com/image.png');
        expect(saved).toContain('z'.repeat(101000));
        expect(saved).not.toContain('BINARY_BYTES');
        expect(mockGenerateContent).not.toHaveBeenCalled();
      },
    );

    // 【補足】境界値テスト。5 万文字以下なら本文全体、超えたら先頭 5 万文字だけを返し、
    // どのサイズでも保存ファイルは本文と完全一致すること（末尾 'TAIL' で切り詰めの有無を判別）。
    it.each([10000, 10001, 49999, 50000, 50001])(
      'saves direct materials at every size: %s',
      async (length) => {
        vi.spyOn(configService, 'getConfigValue').mockReturnValue({ direct: ['selected-model'] });
        const body = 'x'.repeat(length - 4) + 'TAIL';
        mockFetchFn.mockResolvedValue(
          createMockResponse({
            body,
            headers: { 'content-type': 'text/plain' },
          }),
        );
        const result = await new WebFetchTool(mockConfig)
          .build({ url: 'https://example.com', prompt: 'read' })
          .execute(new AbortController().signal);
        if (length <= 50000) {
          expect(result.llmContent).toContain(body);
        } else {
          expect(
            String(result.llmContent).split(
              '\n\n[WebFetch content truncated',
            )[0],
          ).toBe(body.slice(0, 50000));
        }
        expect(await fs.readFile(sourcePath(result.llmContent), 'utf8')).toBe(body);
        expect(mockGenerateContent).not.toHaveBeenCalled();
      },
    );

    // 【補足】保存に失敗しても（tool-outputs をファイルとして先に作りディレクトリ作成を妨害）ツールは失敗させず、
    // プレビューと「Local page source unavailable」の案内を返すこと。存在しない保存先を案内しない。
    it('returns the direct preview with an unavailable notice when saving fails', async () => {
      vi.spyOn(configService, 'getConfigValue').mockReturnValue({ direct: ['selected-model'] });
      await fs.writeFile(
        path.join(sourceRoot, 'tool-outputs'),
        'blocks directory',
      );
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: 'x'.repeat(50001),
          headers: { 'content-type': 'text/plain' },
        }),
      );
      const result = await new WebFetchTool(mockConfig)
        .build({ url: 'https://example.com', prompt: 'read' })
        .execute(new AbortController().signal);
      expect(String(result.llmContent)).toContain(
        'Local page source unavailable',
      );
      expect(String(result.llmContent)).not.toContain('[Local page source]');
      expect(
        String(result.llmContent).split('\n\n[WebFetch content truncated')[0],
      ).toBe('x'.repeat(50000));
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });
    // 【補足】リモートアダプターが失敗してローカル fetch にフォールバックした場合も direct モードを維持すること。
    it('keeps direct mode when the remote fetch falls back locally', async () => {
      vi.spyOn(configService, 'getConfigValue').mockReturnValue({ direct: ['selected-model'] });
      const adapter = vi
        .fn()
        .mockRejectedValue(new Error('remote unavailable'));
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: 'local body',
          headers: { 'content-type': 'text/plain' },
        }),
      );
      const result = await new WebFetchTool(mockConfig, adapter)
        .build({ url: 'https://example.com', prompt: 'read' })
        .execute(new AbortController().signal);
      expect(adapter).toHaveBeenCalledOnce();
      expect(result.llmContent).toContain('local body');
      expect(mockGenerateContent).not.toHaveBeenCalled();
      expect(await fs.readFile(sourcePath(result.llmContent), 'utf8')).toBe('local body');
    });
  });

  // 【補足】summary モード（既定の beforeEach 設定）での要約と全文保存の連携を検証するグループ。
  describe('summary and source mode', () => {
    // 【補足】事前承認判定関数（第 3 引数で注入）の結果で二次モデルへのプロンプトが変わること。
    //   - 承認済み（公式ドキュメント等）: 'documentation excerpts'（ドキュメント抜粋を許可する指示）
    //   - 未承認: '125-character maximum'（引用は 125 文字までに制限。著作権配慮の指示と【推測】）
    // config を build 時のコンテキストから受け取る（コンストラクタでは undefined）経路も確認している。
    it.each([true, false])(
      'uses the injected preapproval verdict after rebuilding with context: %s',
      async (approved) => {
        mockFetchFn.mockResolvedValue(
          createMockResponse({
            body: '<h1>Documentation</h1>',
            headers: { 'content-type': 'text/html' },
          }),
        );
        mockGenerateContent.mockResolvedValue('summary');
        const signal = new AbortController().signal;
        const tool = new WebFetchTool(
          undefined,
          undefined,
          (hostname, pathname) =>
            approved && hostname === 'example.com' && pathname === '/docs',
        );
        await tool
          .build(
            { url: 'https://example.com/docs', prompt: 'summarize' },
            { config: mockConfig, promptId: 'test', signal },
          )
          .execute(signal);
        const prompt = mockGenerateContent.mock.calls[0][0].prompt.messages[0]
          .content;
        expect(prompt.includes('125-character maximum')).toBe(!approved);
        expect(prompt.includes('documentation excerpts')).toBe(approved);
      },
    );

    it.each([
      [
        'https://example.com',
        'text/html',
        '<h1>Local body</h1>',
        'Converted: <h1>Local body</h1>',
      ],
      [
        'https://docs.python.org/page.md',
        'text/markdown',
        '# Markdown body',
        '# Markdown body',
      ],
    ])(
      // 【補足】HTML は Markdown に変換して保存、Markdown（text/markdown）はそのまま保存し、
      // 結果には要約が入ること。
      'saves %s before returning a consistent summary and source',
      async (url, type, body, saved) => {
        mockFetchFn.mockResolvedValue(
          createMockResponse({ body, headers: { 'content-type': type } }),
        );
        mockGenerateContent.mockResolvedValue('short summary');
        const result = await new WebFetchTool(mockConfig)
          .build({ url, prompt: 'summarize' })
          .execute(new AbortController().signal);
        expect(await fs.readFile(sourcePath(result.llmContent), 'utf8')).toBe(
          saved,
        );
        expect(result.llmContent).toContain('short summary');
        expect(result.toolUseResult).toMatchObject({
          result: result.llmContent,
        });
        expect(result.returnDisplay).toMatchObject({
          result: result.llmContent,
        });
      },
    );

    // 【補足】リモート取得の summary モード:
    //   - 保存ファイルには本文末尾・巨大リンクテキストまで全部入れ、画像バイナリは入れない
    //   - 結果にはリモートが返した取得時刻（fetchedAt）を使う
    //   - 二次モデルへの素材は 1 つの予算（10 万文字）内に収める: 本文は切り詰め（末尾 'retained tail' は入らない）、
    //     巨大すぎるリンクは除外、小さい参照リンク・画像 URL は残す
    it('saves full remote body and metadata while keeping summary materials within one budget', async () => {
      const adapter = vi.fn().mockResolvedValue({
        content: 'x'.repeat(110000) + '\n# Tail\nretained tail',
        contentType: 'text/plain',
        links: {
          external: [
            { href: 'https://example.com/docs' },
            { href: 'https://example.com/large', text: 'z'.repeat(21000) },
          ],
        },
        media: {
          images: [
            { src: 'https://example.com/image.png', data: 'DO_NOT_SAVE_BYTES' },
          ],
        },
        fetchedAt: '2026-10-22T01:00:00.000Z',
      });
      mockGenerateContent.mockResolvedValue('remote summary');
      const result = await new WebFetchTool(mockConfig, adapter)
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(new AbortController().signal);
      const file = await fs.readFile(sourcePath(result.llmContent), 'utf8');
      expect(file).toContain('retained tail');
      expect(file).toContain('z'.repeat(21000));
      expect(file).not.toContain('DO_NOT_SAVE_BYTES');
      expect(result.llmContent).toContain('2026-10-22T01:00:00.000Z');
      const prompt = mockGenerateContent.mock.calls[0][0].prompt.messages[0]
        .content as string;
      expect(prompt).toContain('https://example.com/docs');
      expect(prompt).not.toContain('https://example.com/large');
      expect(prompt).not.toContain('retained tail');
      const contentStart = prompt.indexOf('x'.repeat(20));
      const lastReference = prompt.indexOf('https://example.com/image.png');
      expect(lastReference - contentStart).toBeLessThan(100000);
    });

    it.each([
      {
        bodyLength: 100000,
        withReferences: false,
        saveFails: false,
        truncated: false,
      },
      {
        bodyLength: 100001,
        withReferences: false,
        saveFails: false,
        truncated: true,
      },
      {
        bodyLength: 90000,
        withReferences: true,
        saveFails: false,
        truncated: true,
      },
      {
        bodyLength: 100001,
        withReferences: false,
        saveFails: true,
        truncated: true,
      },
    ])(
      // 【補足】要約素材の切り詰めを正確に報告すること（%j はオブジェクトを JSON で表示）。
      //   - 本文 10 万文字ちょうど: 切り詰めなし / 10 万 1 文字: 切り詰めあり
      //   - 本文 9 万 + 参照リンク 1.9 万: 合計が予算を超えるので切り詰めあり
      // 切り詰め時は、二次モデルに「一部しか見ていない、全体に無いと結論するな」と伝え、
      // 結果にも「Summary input was truncated」と保存ファイルを Read/Grep する案内を入れる。
      // 保存失敗時は存在しないファイルを案内しないこと。
      'reports summary body truncation accurately: %j',
      async ({ bodyLength, withReferences, saveFails, truncated }) => {
        const body = 'x'.repeat(bodyLength);
        const adapter = withReferences
          ? async () => ({
              content: body,
              contentType: 'text/plain',
              links: {
                external: [
                  { href: 'https://example.com/ref', text: 'r'.repeat(19000) },
                ],
              },
            })
          : undefined;
        if (!adapter)
          mockFetchFn.mockResolvedValue(
            createMockResponse({
              body,
              headers: { 'content-type': 'text/plain' },
            }),
          );
        if (saveFails)
          await fs.writeFile(
            path.join(sourceRoot, 'tool-outputs'),
            'blocks directory creation',
          );
        mockGenerateContent.mockResolvedValue('summary');
        const result = await new WebFetchTool(mockConfig, adapter)
          .build({ url: 'https://example.com', prompt: 'summarize' })
          .execute(new AbortController().signal);
        const prompt = mockGenerateContent.mock.calls[0][0].prompt.messages[0]
          .content as string;
        const material = prompt.match(
          /Web page content:\n---\n([\s\S]*?)\n---/,
        )![1];
        expect(material.length).toBeLessThanOrEqual(100000);
        expect(
          prompt.includes('You are seeing only part of the page body'),
        ).toBe(truncated);
        expect(
          String(result.llmContent).includes('Summary input was truncated'),
        ).toBe(truncated);
        if (truncated)
          expect(prompt).toContain(
            'Do not conclude that information is absent from the full page',
          );
        if (saveFails) {
          expect(result.llmContent).toContain('Local page source unavailable');
          expect(result.llmContent).not.toContain('complete local file below');
          expect(result.llmContent).not.toContain('Full readable source');
        } else {
          expect(
            await fs.readFile(sourcePath(result.llmContent), 'utf8'),
          ).toContain(body);
          if (truncated)
            expect(result.llmContent).toContain(
              'Use Read or Grep on the complete local file below',
            );
        }
        expect(result.toolUseResult).toMatchObject({
          result: result.llmContent,
        });
        expect(result.returnDisplay).toMatchObject({
          result: result.llmContent,
        });
      },
    );

    // 【補足】リモート取得が失敗しローカル fetch にフォールバックした場合、ローカル取得の内容を保存すること。
    it('saves the local fallback source when the remote request fails', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: 'fallback body',
          headers: { 'content-type': 'text/plain' },
        }),
      );
      mockGenerateContent.mockResolvedValue('fallback summary');
      const result = await new WebFetchTool(mockConfig, async () => {
        throw new Error('remote failure');
      })
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(new AbortController().signal);
      expect(await fs.readFile(sourcePath(result.llmContent), 'utf8')).toBe(
        'fallback body',
      );
    });

    // 【補足】キャッシュ再利用時: fetch は 1 回だけで、取得時刻もキャッシュ時のものを使うが、
    // 保存ファイルは「今実行しているセッション」のディレクトリに新しく書くこと（別セッションのファイルを参照させない）。
    it('reuses cached content and fetch time but writes into the executing session', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: 'cached',
          headers: { 'content-type': 'text/plain' },
        }),
      );
      mockGenerateContent.mockResolvedValue('summary');
      const tool = new WebFetchTool(mockConfig);
      const first = await tool
        .build({ url: 'https://example.com', prompt: 'first' })
        .execute(new AbortController().signal);
      vi.mocked(mockConfig.getSessionId).mockReturnValue('second-session');
      const second = await tool
        .build({ url: 'https://example.com', prompt: 'second' })
        .execute(new AbortController().signal);
      expect(sourcePath(second.llmContent)).toContain('session-second-session');
      expect(sourcePath(first.llmContent)).not.toBe(
        sourcePath(second.llmContent),
      );
      expect(String(first.llmContent).match(/Fetched at: .+/)?.[0]).toBe(
        String(second.llmContent).match(/Fetched at: .+/)?.[0],
      );
      expect(mockFetchFn).toHaveBeenCalledTimes(1);
      expect(await fs.readFile(sourcePath(second.llmContent), 'utf8')).toBe(
        'cached',
      );
    });

    // 【補足】要約（二次モデル）が失敗してもツールはエラーにせず、「Summary unavailable」と保存ファイルを返すこと。
    // ページの再取得もしない。LLM は保存ファイルを Read して内容を確認できる。
    it('returns the saved file when summarization fails without refetching', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: 'available source',
          headers: { 'content-type': 'text/plain' },
        }),
      );
      mockGenerateContent.mockRejectedValue(new Error('model unavailable'));
      const result = await new WebFetchTool(mockConfig)
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(new AbortController().signal);
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Summary unavailable');
      expect(await fs.readFile(sourcePath(result.llmContent), 'utf8')).toBe(
        'available source',
      );
      expect(mockFetchFn).toHaveBeenCalledTimes(1);
    });

    // 【補足】保存に失敗しても要約は返し、存在しないファイルパスは案内しないこと。
    it('returns the summary without a false file path when saving fails', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: 'content',
          headers: { 'content-type': 'text/plain' },
        }),
      );
      mockGenerateContent.mockResolvedValue('usable summary');
      await fs.writeFile(
        path.join(sourceRoot, 'tool-outputs'),
        'blocks directory',
      );
      const result = await new WebFetchTool(mockConfig)
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(new AbortController().signal);
      expect(result.llmContent).toContain('usable summary');
      expect(result.llmContent).toContain('Local page source unavailable');
      expect(result.llmContent).not.toContain('Full readable source');
      expect(result.error).toBeUndefined();
    });

    // 【補足】要約中にユーザーがキャンセルした場合、「要約失敗 → 保存ファイルを返す成功扱い」にせず、
    // キャンセルとして返すこと。キャンセルの意図を尊重するため。
    it('does not turn a cancelled summary into a file success', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: 'content',
          headers: { 'content-type': 'text/plain' },
        }),
      );
      const controller = new AbortController();
      mockGenerateContent.mockImplementation(async () => {
        controller.abort();
        throw new Error('provider stopped');
      });
      const result = await new WebFetchTool(mockConfig)
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(controller.signal);
      expect(result.llmContent).not.toContain('Full readable source');
      expect(result.llmContent).toContain('cancelled');
    });

    // 【補足】HTTP エラー（404）やリダイレクト（302）応答の場合は、ページ本文が無いのでファイルを一切作らないこと。
    it.each([404, 302])('does not save an HTTP %s result', async (status) => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status,
          headers: { location: 'https://another.example/page' },
        }),
      );
      await new WebFetchTool(mockConfig)
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(new AbortController().signal);
      expect(await fs.readdir(sourceRoot)).toEqual([]);
    });
  });

  // 【補足】リモートコンテンツアダプター: WebFetchTool の第 2 引数で注入できる外部の取得サービス
  // （【推測】サーバー側でページ取得・レンダリングを行う仕組み）。失敗時はローカル fetch へ 1 回だけフォールバックする。
  describe('remote content adapter', () => {
    it('falls back once when the remote adapter fails', async () => {
      const adapter = vi
        .fn()
        .mockRejectedValue(new Error('remote unavailable'));
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          body: 'local text',
          headers: { 'content-type': 'text/plain' },
        }),
      );
      mockGenerateContent.mockResolvedValue('answer');
      const result = await new WebFetchTool(mockConfig, adapter)
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(new AbortController().signal);
      expect(adapter).toHaveBeenCalledTimes(1);
      expect(mockFetchFn).toHaveBeenCalledTimes(1);
      expect(result.error).toBeUndefined();
    });

    // 【補足】キャンセルが原因でアダプターが失敗した場合は、ローカルへフォールバックしないこと（無駄な通信を防ぐ）。
    it('does not fetch locally after cancellation', async () => {
      const controller = new AbortController();
      const adapter = vi.fn(async () => {
        controller.abort();
        throw controller.signal.reason;
      });
      await new WebFetchTool(mockConfig, adapter)
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(controller.signal);
      expect(mockFetchFn).not.toHaveBeenCalled();
    });
  });

  // 【補足】アダプターが返したリンク・画像の alt・動画の URL は二次モデルへの入力に含めるが、
  // 画像のバイナリデータは含めないこと。また URL は http→https に昇格・正規化（末尾 /）されてアダプターに渡る。
  it('includes remote links and media descriptions in model input without embedding media data', async () => {
    const adapter = vi.fn().mockResolvedValue({
      content: '<p>Body</p>',
      contentType: 'text/html',
      links: {
        internal: [{ href: 'https://example.com/docs', text: 'Docs' }],
      },
      media: {
        images: [
          {
            src: 'https://example.com/a.png',
            alt: 'A picture',
            data: 'BINARY_PAYLOAD',
          },
        ],
        videos: [{ src: 'https://example.com/a.mp4', desc: 'A video' }],
      },
    });
    mockGenerateContent.mockResolvedValue('answer');
    const result = await new WebFetchTool(mockConfig, adapter)
      .build({ url: 'http://example.com', prompt: 'Find links and media' })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    const input = JSON.stringify(mockGenerateContent.mock.calls[0]);
    expect(input).toContain('Converted: <p>Body</p>');
    expect(input).toContain('https://example.com/docs');
    expect(input).toContain('A picture');
    expect(input).toContain('https://example.com/a.mp4');
    expect(input).not.toContain('BINARY_PAYLOAD');
    expect(adapter.mock.calls[0][0]).toBe('https://example.com/');
    expect(mockGenerateContent).toHaveBeenCalledTimes(1);
    expect(mockFetchFn).not.toHaveBeenCalled();
  });

  // 【補足】本文が上限を超え、リンクが 1000 件ある場合: 素材全体は 10 万文字以内、リンク・メディア部分は
  // 2 万文字以内に制限され、先頭のリンクは残り後方（999 番）は落ちること。本文が長くても参照情報が消えないよう
  // 別枠の予算を持たせている。
  it('keeps bounded remote references visible when the body exceeds the model limit', async () => {
    const links = {
      internal: Array.from({ length: 1000 }, (_, i) => ({
        href: `https://example.com/docs/${i}`,
        text: 'Reference',
      })),
    };
    const adapter = vi.fn().mockResolvedValue({
      content: 'x'.repeat(110_000),
      contentType: 'text/plain',
      links,
    });
    mockGenerateContent.mockResolvedValue('answer');
    const result = await new WebFetchTool(mockConfig, adapter)
      .build({ url: 'https://example.com', prompt: 'Find links' })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    const input = JSON.stringify(mockGenerateContent.mock.calls[0]);
    expect(input).toContain('https://example.com/docs/0');
    expect(input).not.toContain('https://example.com/docs/999');
    const modelPrompt = mockGenerateContent.mock.calls[0][0].prompt.messages[0]
      .content as string;
    const materials = modelPrompt
      .split('Web page content:\n---\n')[1]
      .split('\n---\n')[0];
    expect(materials.length).toBeLessThanOrEqual(100000);
    expect(modelPrompt).toContain('You are seeing only part of the page body');
    expect(
      materials.slice(materials.indexOf('\n\nPage links and media')).length,
    ).toBeLessThanOrEqual(20000);
    expect(mockFetchFn).not.toHaveBeenCalled();
  });

  // 【補足】リモートアダプター利用時の境界条件。
  describe('remote adapter boundaries', () => {
    // 【補足】コンストラクタに config を渡さない場合でも、executeWithContext のコンテキストの config を使って動作すること。
    it('uses the execution context when the product tool has no initial context', async () => {
      const adapter = vi
        .fn()
        .mockResolvedValue({ content: 'remote', contentType: 'text/plain' });
      mockGenerateContent.mockResolvedValue('answer');
      const invocation = new WebFetchTool(undefined, adapter).build({
        url: 'https://example.com',
        prompt: 'summarize',
      });
      const result = await invocation.executeWithContext!({
        config: mockConfig,
        signal: new AbortController().signal,
        promptId: 'prompt',
      });
      expect(result.error).toBeUndefined();
      expect(adapter).toHaveBeenCalledTimes(1);
      expect(mockFetchFn).not.toHaveBeenCalled();
    });
    // 【補足】要約が失敗しても、アダプターもローカル fetch も再実行しないこと。
    it('does not refetch after model processing fails', async () => {
      const adapter = vi
        .fn()
        .mockResolvedValue({ content: 'remote', contentType: 'text/plain' });
      mockGenerateContent.mockRejectedValue(new Error('model failure'));
      await new WebFetchTool(mockConfig, adapter)
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(new AbortController().signal);
      expect(adapter).toHaveBeenCalledTimes(1);
      expect(mockFetchFn).not.toHaveBeenCalled();
    });
    // 【補足】アダプターが別オリジンへのリダイレクトを報告した場合、内容を返さず「REDIRECT DETECTED」として
    // LLM に通知すること（別サイトへの自動追従を防ぐ。ローカル fetch と同じ挙動）。
    it('preserves cross-origin redirect reporting', async () => {
      const adapter = vi.fn().mockResolvedValue({
        content: 'remote',
        contentType: 'text/plain',
        redirectedUrl: 'https://different.example.com/page',
      });
      const result = await new WebFetchTool(mockConfig, adapter)
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(new AbortController().signal);
      expect(result.llmContent).toContain('REDIRECT DETECTED');
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });
    // 【補足】認証情報入り URL（user:secret@...）のような不正 URL は、リモートサービスにもローカル fetch にも送らないこと。
    // 資格情報を外部サービスへ漏らさないための安全策。
    it('validates URLs before sending them to the remote service', async () => {
      const adapter = vi.fn();
      await new WebFetchTool(mockConfig, adapter)
        .build({ url: 'https://user:secret@example.com', prompt: 'summarize' })
        .execute(new AbortController().signal);
      expect(adapter).not.toHaveBeenCalled();
      expect(mockFetchFn).not.toHaveBeenCalled();
    });
    // 【補足】全体の制限時間（120 秒）でリモート取得が中断された場合は、ローカルへフォールバックせずエラーで終えること。
    // vi.useFakeTimers() で偽タイマーに切り替え、advanceTimersByTimeAsync で時間を一気に進めて待たずに検証する。
    // アダプターは中断シグナル（signal）の abort イベントで reject するまで永遠に待つ Promise を返す。
    it('does not fall back when the overall deadline aborts remote fetch', async () => {
      vi.useFakeTimers();
      const adapter = vi.fn(
        (_url: string, signal: AbortSignal) =>
          new Promise<never>((_, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            }),
          ),
      );
      const pending = new WebFetchTool(mockConfig, adapter)
        .build({ url: 'https://example.com', prompt: 'summarize' })
        .execute(new AbortController().signal);
      await vi.advanceTimersByTimeAsync(120_000);
      const result = await pending;
      expect(result.error).toBeDefined();
      expect(mockFetchFn).not.toHaveBeenCalled();
    });
  });

  // 【補足】build() 時のパラメータ検証。url / prompt の必須チェック、URL 形式、プロトコル（http/https のみ）を確認する。
  // ここで弾かれると実行前にエラーとして LLM に返る。
  describe('validateToolParamValues', () => {
    it('should throw if url is missing', () => {
      const tool = new WebFetchTool(mockConfig);
      expect(() =>
        tool.build({ url: '', prompt: 'test' } as WebFetchToolParams),
      ).toThrow("The 'url' parameter is required.");
    });

    it('should throw if prompt is missing', () => {
      const tool = new WebFetchTool(mockConfig);
      expect(() =>
        tool.build({
          url: 'https://example.com',
          prompt: '',
        } as WebFetchToolParams),
      ).toThrow("The 'prompt' parameter is required.");
    });

    it('should throw if url is invalid', () => {
      const tool = new WebFetchTool(mockConfig);
      expect(() => tool.build({ url: 'not-a-url', prompt: 'test' })).toThrow(
        'Invalid URL: "not-a-url"',
      );
    });

    it('should throw for unsupported protocol', () => {
      const tool = new WebFetchTool(mockConfig);
      expect(() =>
        tool.build({ url: 'ftp://example.com', prompt: 'test' }),
      ).toThrow('Unsupported protocol');
    });

    it('should pass for valid url and prompt', () => {
      const tool = new WebFetchTool(mockConfig);
      expect(() =>
        tool.build({
          url: 'https://example.com',
          prompt: 'Summarize this page',
        }),
      ).not.toThrow();
    });
  });

  // 【補足】getDescription は UI に表示する実行内容の説明。ホスト名だけを含め、パス等は出さない。
  describe('getDescription', () => {
    it('should include hostname in description', () => {
      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/page',
        prompt: 'test',
      });
      expect(invocation.getDescription()).toBe(
        'Fetching content from example.com',
      );
    });
  });

  // 【補足】実行時（execute）の正常系・エラー系・タイムアウト・進捗通知・二次モデル呼び出し内容を検証するグループ。
  describe('execute', () => {
    // 【補足】同一オリジン内のリダイレクト（302 → /next）を追従した先で、本文ストリームの読み込みが失敗した場合に
    // 例外で落ちずエラー結果を返すこと。ここでは本物の Response と ReadableStream を使って読み込みエラーを発生させる。
    it('returns an error when the redirected response body fails', async () => {
      const response = new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error('body stream interrupted'));
          },
        }),
        { status: 200 },
      );
      mockFetchFn
        .mockResolvedValueOnce(
          createMockResponse({
            status: 302,
            headers: { location: '/next' },
          }),
        )
        .mockResolvedValueOnce(response);
      const result = await new WebFetchTool(mockConfig)
        .build({
          url: 'https://example.com/start',
          prompt: 'summarize',
        })
        .execute(new AbortController().signal);
      expect(result.error).toBeDefined();
    });

    // 【補足】基本の正常系: HTML を取得し、二次モデルの要約結果が llmContent に入ること。
    it('should fetch URL and process with secondary model', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><body>Hello World</body></html>',
        }),
      );

      mockGenerateContent.mockResolvedValue('Summarized: Hello World');

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com',
        prompt: 'Summarize this page',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('Summarized: Hello World');
      expect(result.error).toBeUndefined();
    });

    // 【補足】二次モデルが失敗し（504 Gateway Time-out）、かつ保存先も使えない（getProjectTempDir が例外）場合、
    // WEB_FETCH_PROCESSING_ERROR を返し、診断データ（telemetry 用の result.data）に段階・分類・HTTP ステータス・
    // ネットワークエラーコードと二次モデル情報（モデル名・所要時間等）を入れること。
    // 一方、URL やプロンプト（ユーザー情報を含みうる）は診断データに入れないことも確認する。
    // 保存先を壊しているのは、保存ファイル付きの「要約失敗でも成功扱い」の経路を避け、エラー経路を通すため【推測】。
    it('reports secondary model failure diagnostics', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><body>Hello World</body></html>',
        }),
      );
      vi.spyOn(mockConfig.storage, 'getProjectTempDir').mockImplementation(
        () => {
          throw new Error('storage unavailable');
        },
      );
      mockGenerateContent.mockRejectedValue(
        Object.assign(new Error('Gateway Time-out'), {
          status: 504,
          code: 'UND_ERR_CONNECT_TIMEOUT',
        }),
      );

      const invocation = new WebFetchTool(mockConfig).build({
        url: 'https://example.com',
        prompt: 'Summarize this page',
      });

      const result = await invocation.execute(new AbortController().signal);

      expect(result.error?.type).toBe(ToolErrorType.WEB_FETCH_PROCESSING_ERROR);
      expect(result.data).toEqual(
        expect.objectContaining({
          tool_error_stage: 'secondary_model_request',
          tool_error_subtype: 'http_5xx',
          http_status: 504,
          network_error_code: 'UND_ERR_CONNECT_TIMEOUT',
        }),
      );
      expect(result.data).not.toHaveProperty('web_fetch_stage');
      expect(result.data).not.toHaveProperty('web_fetch_secondary_model');
      expect(result.data).not.toHaveProperty('url');
      expect(result.data).not.toHaveProperty('prompt');
      const details = JSON.parse(
        result.data?.['tool_error_details_json'] as string,
      );
      expect(details).toEqual(
        expect.objectContaining({
          schema_version: 1,
          tool: 'WebFetch',
          stage: 'secondary_model_request',
          subtype: 'http_5xx',
          secondary_model: expect.objectContaining({
            used: true,
            model: 'lite',
            provider: 'qoder',
            status: 504,
            error_code: 'UND_ERR_CONNECT_TIMEOUT',
          }),
        }),
      );
      expect(details.secondary_model['duration_ms']).toEqual(
        expect.any(Number),
      );
    });

    // 【補足】セッション ID の不変条件違反（SessionIdInvariantError: 処理中にセッション ID が変わった等）の場合、
    // 内部エラー詳細を LLM に見せず、「WebFetch は使えないので WebFetch なしで続けて」という固定メッセージを返すこと。
    // LLM が同じツールを無駄に再試行し続けないようにするため【推測】。
    it('returns a stable unavailable result when the session invariant fails', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><body>Hello World</body></html>',
        }),
      );
      mockGenerateContent.mockRejectedValue(
        new SessionIdInvariantError('utility session id changed'),
      );

      const invocation = new WebFetchTool(mockConfig).build({
        url: 'https://example.com',
        prompt: 'Summarize this page',
      });

      const result = await invocation.execute(new AbortController().signal);

      expect(result.error).toEqual({
        message:
          'WebFetch is unavailable because its model session context is invalid. Continue without WebFetch.',
        type: ToolErrorType.WEB_FETCH_PROCESSING_ERROR,
      });
      expect(result.llmContent).not.toContain('utility session id changed');
    });

    // 【補足】タイムアウトによる中断とソケットエラーが同時に起きた場合、根本原因であるタイムアウトを報告すること。
    // AbortSignal.timeout をスパイして手動で abort できるシグナルを返させ、fetch 内で abort してからソケットエラーを投げる。
    // try/finally で必ずスパイを元に戻している。
    it('reports the total timeout instead of a competing socket error', async () => {
      const total = new AbortController();
      const timeoutReason = new DOMException(
        'Request timed out after 60000ms',
        'TimeoutError',
      );
      const socketError = Object.assign(new Error('socket closed'), {
        code: 'ECONNRESET',
      });
      const timeoutSpy = vi
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(total.signal);
      mockFetchFn.mockImplementation(async () => {
        total.abort(timeoutReason);
        throw socketError;
      });

      try {
        const tool = new WebFetchTool(mockConfig);
        const invocation = tool.build({
          url: 'https://example.com',
          prompt: 'Summarize this page',
        });
        const result = await invocation.execute(new AbortController().signal);

        expect(result.error?.message).toContain(
          'Request timed out after 60000ms',
        );
        expect(result.error?.message).not.toContain('socket closed');
        expect(result.error?.message).not.toContain('ECONNRESET');
      } finally {
        timeoutSpy.mockRestore();
      }
    });

    // 【補足】要約が永遠に終わらない（解決しない Promise）場合、全体の制限時間 120 秒で打ち切りエラーを返すこと。
    // 診断データに overall_deadline / timeout と所要時間を入れ、締め切り後は進捗通知（ハートビート）が止まることも確認。
    // 締め切り後も更新が続くと、終了済みのツールの表示が更新され続けるなどの不具合になる。
    it('returns a terminal error when the full WebFetch deadline expires', async () => {
      vi.useFakeTimers();
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><body>Hello World</body></html>',
        }),
      );
      mockGenerateContent.mockReturnValue(new Promise(() => {}));

      const invocation = new WebFetchTool(mockConfig).build({
        url: 'https://example.com',
        prompt: 'Summarize this page',
      });
      const updates: unknown[] = [];
      const execution = invocation.execute(
        new AbortController().signal,
        (output) => updates.push(output),
      );
      await vi.waitFor(() =>
        expect(mockGenerateContent).toHaveBeenCalledTimes(1),
      );
      await vi.advanceTimersByTimeAsync(120_000);
      const result = await execution;
      const updatesAtDeadline = updates.length;
      await vi.advanceTimersByTimeAsync(2_000);

      expect(result.error).toEqual({
        message: 'WebFetch timed out after 120000ms.',
        type: ToolErrorType.WEB_FETCH_PROCESSING_ERROR,
      });
      expect(result.data).toEqual(
        expect.objectContaining({
          tool_error_stage: 'overall_deadline',
          tool_error_subtype: 'timeout',
        }),
      );
      const details = JSON.parse(
        result.data?.['tool_error_details_json'] as string,
      );
      expect(details).toEqual(
        expect.objectContaining({
          timeout_ms: 120_000,
          duration_ms: expect.any(Number),
        }),
      );
      expect(updates.length).toBe(updatesAtDeadline);
    });

    // 【補足】WebFetch は実行中に進捗表示を更新できるツールであることを宣言していること。
    it('should advertise live output support (canUpdateOutput)', () => {
      const tool = new WebFetchTool(mockConfig);
      expect(tool.canUpdateOutput).toBe(true);
    });

    // 【補足】実行中、取得開始時と要約中に進捗テキストを updateOutput コールバックで通知すること。
    it('should emit live progress while fetching and summarizing', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/html' },
          body: '<html><body>Hello World</body></html>',
        }),
      );

      mockGenerateContent.mockResolvedValue('Summarized: Hello World');

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/page',
        prompt: 'Summarize this page',
      });

      const updates: string[] = [];
      const result = await invocation.execute(
        new AbortController().signal,
        (output) => {
          if (typeof output === 'string') {
            updates.push(output);
          }
        },
      );

      expect(result.llmContent).toContain('Summarized: Hello World');
      // Initial fetch progress line so the UI shows movement immediately.
      // （UI がすぐに動きを見せられるよう、取得開始時の進捗行が出ること）
      expect(
        updates.some((u) => u.includes('Fetching content from example.com')),
      ).toBe(true);
      // Heartbeat while the secondary model summarizes, so it never looks stuck.
      // （二次モデルが要約している間もハートビートを出し、止まって見えないようにすること）
      expect(
        updates.some((u) =>
          u.includes('Analyzing fetched content with the model'),
        ),
      ).toBe(true);
    });

    // 【補足】モデルポリシー取得コールバック（config.getModelPolicy）が undefined を返した場合、既定の二次モデルで要約すること。
    // あわせて、モデル呼び出し（inference）に渡す要求の中身を細かく確認する:
    //   - 推論（reasoning/thinking）を無効化し、出力上限 8192 トークン、temperature は選択結果のまま
    //   - プロンプトは user メッセージ 1 件、中断シグナル付き
    //   - qoder 拡張情報（プロバイダー向けメタデータ）にセッション ID、タスク ID 'agent_summary'、業務種別 'webfetch_summary'
    // 要約は軽い処理なので、思考を省いてコストと遅延を抑える意図と【推測】。
    it('should fall back to default secondary model when model policy returns undefined', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'Weather content',
        }),
      );
      mockGenerateContent.mockResolvedValue('Processed weather content');
      const getModelPolicy = vi.fn().mockResolvedValue(undefined);

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/weather',
        prompt: 'Summarize this page',
      });
      const result = await invocation.executeWithContext!({
        signal: new AbortController().signal,
        sessionId: 'session-from-tool-context',
        config: {
          getModelPolicy,
        } as unknown as Config,
      });

      expect(result.llmContent).toContain('Processed weather content');
      expect(result.error).toBeUndefined();
      expect(getModelPolicy).toHaveBeenCalledWith(
        'web_fetch',
        'session-from-tool-context',
        0,
        undefined,
        expect.any(AbortSignal),
        undefined,
      );
      expect(select).toHaveBeenCalledWith({ purpose: 'web_fetch' });
      expect(inference).toHaveBeenCalledWith(
        expect.objectContaining({
          resolution: {
            model: secondaryModel,
            config: {
              reasoning: { effort: 'none', thinking: { type: 'disabled' } },
              context: { maxOutputTokens: 8192 },
              sampling: { temperature: 0.2 },
            },
          },
          prompt: { messages: [{ role: 'user', content: expect.any(String) }] },
          control: { signal: expect.any(AbortSignal) },
          qoder: expect.objectContaining({
            identity: expect.objectContaining({
              sessionId: 'session-from-tool-context',
            }),
            taskRouting: { taskId: 'agent_summary', policyTaskId: undefined },
            business: expect.objectContaining({
              type: 'webfetch_summary',
              sub_task: 'webfetch_summary',
            }),
          }),
        }),
      );
    });

    // 【補足】親処理の業務情報（businessInfoContext）とリクエストセット ID（requestSetIdContext）が
    // AsyncLocalStorage 的なコンテキストで渡されている場合、WebFetch の要約呼び出しでは
    //   - type / sub_task を固定値 'webfetch_summary' に置き換え、その他の項目（id, model_key 等）は親から引き継ぐ
    //   - 環境変数 ENV_BUSINESS_SUB_TASK よりも固定値を優先する
    //   - 親の business オブジェクト自体は書き換えない（最後の 2 つの expect）
    // ことを確認する。context.run(値, 関数) は、関数の実行中（非同期の続きも含む）だけその値を見せる仕組み。
    it.each([
      ['agent', undefined],
      ['code_review', 'web_fetch'],
    ])(
      'uses fixed web summary business type with parent type %s',
      async (type, policySubTask) => {
        vi.stubEnv(ENV_BUSINESS_SUB_TASK, 'env-subtask');
        mockFetchFn.mockResolvedValue(
          createMockResponse({
            headers: { 'content-type': 'text/plain' },
            body: 'Weather content',
          }),
        );
        mockGenerateContent.mockResolvedValue('Processed weather content');
        const business = {
          version: '1',
          product: 'app',
          id: 'parent-business',
          type,
          model_key: 'parent-model',
          sub_task: 'parent-subtask',
        };
        const getModelPolicy = vi.fn().mockResolvedValue({
          labels: { taskId: 'sdk_scene', subTask: policySubTask },
        });
        const invocation = new WebFetchTool(mockConfig).build({
          url: 'https://example.com/weather',
          prompt: 'Summarize this page',
        });

        const result = await requestSetIdContext.run('parent-set', () =>
          businessInfoContext.run(business, () =>
            invocation.executeWithContext!({
              signal: new AbortController().signal,
              sessionId: 'session-from-tool-context',
              config: { getModelPolicy } as unknown as Config,
            }),
          ),
        );

        expect(result.llmContent).toContain('Processed weather content');
        expect(result.error).toBeUndefined();
        expect(inference).toHaveBeenCalledOnce();
        expect(inference.mock.calls[0][0]).toMatchObject({
          qoder: {
            business: {
              ...business,
              type: 'webfetch_summary',
              sub_task: 'webfetch_summary',
            },
            taskRouting: { taskId: 'agent_summary', policyTaskId: 'sdk_scene' },
            identity: {
              sessionId: 'session-from-tool-context',
              requestSetId: 'parent-set',
            },
          },
        });
        expect(business.type).toBe(type);
        expect(business.sub_task).toBe('parent-subtask');
      },
    );

    // 【補足】モデルポリシーで別モデル（gateway/web-model）に上書きされても、タスクルーティング情報と
    // 出力トークン上限は維持されること。
    // 具体的には、ポリシーの parameters（reasoningEffort: 'max'）は無視され、思考無効・出力上限 8192 が
    // overrideSelection として select に渡り、policyTaskId にはポリシーの taskId（'sdk_scene'）が入る。
    it('should preserve task routing and the output cap when model policy overrides the model', async () => {
      const policyModel = {
        ...testProviderModel('gateway/web-model'),
        source: 'gateway',
      };
      mockGetModel.mockImplementation((key: string) =>
        key === policyModel.key ? policyModel : undefined,
      );
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'Weather content',
        }),
      );
      mockGenerateContent.mockResolvedValue('Processed weather content');
      const getModelPolicy = vi.fn().mockResolvedValue({
        model: 'gateway/web-model',
        parameters: { reasoningEffort: 'max' },
        labels: {
          taskId: 'sdk_scene',
          subTask: 'web_fetch',
        },
      });

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/weather',
        prompt: 'Summarize this page',
      });
      const result = await invocation.executeWithContext!({
        signal: new AbortController().signal,
        sessionId: 'session-from-tool-context',
        config: {
          getModelPolicy,
        } as unknown as Config,
      });

      expect(result.llmContent).toContain('Processed weather content');
      expect(result.error).toBeUndefined();
      expect(select).toHaveBeenCalledWith({
        purpose: 'web_fetch',
        overrideSelection: {
          model: policyModel,
          config: {
            reasoning: { effort: 'none', thinking: { type: 'disabled' } },
            context: { maxOutputTokens: 8192 },
          },
        },
      });
      expect(inference).toHaveBeenCalledWith(
        expect.objectContaining({
          resolution: {
            model: policyModel,
            config: {
              reasoning: { effort: 'none', thinking: { type: 'disabled' } },
              context: { maxOutputTokens: 8192 },
              sampling: { temperature: 0.2 },
            },
          },
          qoder: expect.objectContaining({
            identity: expect.objectContaining({
              sessionId: 'session-from-tool-context',
            }),
            taskRouting: { taskId: 'agent_summary', policyTaskId: 'sdk_scene' },
            business: expect.objectContaining({
              type: 'webfetch_summary',
              sub_task: 'webfetch_summary',
            }),
          }),
        }),
      );
    });

    // 【補足】ポリシーが空オブジェクトの場合も、上書きなしの既定モデル選択（{ purpose: 'web_fetch' }）になること。
    it('should fall back to default secondary model when model policy returns an empty object', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'Weather content',
        }),
      );
      mockGenerateContent.mockResolvedValue('Processed weather content');
      const getModelPolicy = vi.fn().mockResolvedValue({});

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/weather',
        prompt: 'Summarize this page',
      });
      const result = await invocation.executeWithContext!({
        signal: new AbortController().signal,
        config: {
          getModelPolicy,
        } as unknown as Config,
      });

      expect(result.llmContent).toContain('Processed weather content');
      expect(result.error).toBeUndefined();
      expect(select).toHaveBeenCalledWith({ purpose: 'web_fetch' });
    });

    // 【補足】ポリシー取得が失敗した場合は、二次モデルを呼ばずに保存ファイル付きの結果を返すこと（エラーにはしない）。
    // どのモデルを使うべきか分からない状態で勝手に既定モデルを呼ばない設計【推測】。
    it('returns the saved source without secondary inference when model policy fails', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'Weather content',
        }),
      );
      mockGenerateContent.mockResolvedValue('Processed weather content');
      const getModelPolicy = vi
        .fn()
        .mockRejectedValue(new Error('policy failed'));

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/weather',
        prompt: 'Summarize this page',
      });
      const result = await invocation.executeWithContext!({
        signal: new AbortController().signal,
        config: {
          getModelPolicy,
        } as unknown as Config,
      });

      expect(result.error).toBeUndefined();
      expect(await fs.readFile(sourcePath(result.llmContent), 'utf8')).toBe(
        'Weather content',
      );
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });

    // 【補足】ポリシー取得がユーザーのキャンセル（AbortError）で失敗した場合は、
    // 「Web fetch was cancelled.」だけを返し、要約もフォールバックもしないこと。
    it('should not fall back when model policy is aborted', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'Weather content',
        }),
      );
      const abortError = new Error('Operation cancelled by user');
      abortError.name = 'AbortError';
      const getModelPolicy = vi.fn().mockRejectedValue(abortError);

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/weather',
        prompt: 'Summarize this page',
      });
      const result = await invocation.executeWithContext!({
        signal: new AbortController().signal,
        config: {
          getModelPolicy,
        } as unknown as Config,
      });

      expect(result.llmContent).toBe('Web fetch was cancelled.');
      expect(result.error).toBeUndefined();
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });

    // 【補足】ローカル fetch で別オリジンへ 302 リダイレクトされた場合、自動追従せず
    // 「REDIRECT DETECTED」とリダイレクト先 URL を LLM に伝えること（LLM が改めて判断・再取得する）。
    it('should handle cross-origin redirect', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 302,
          headers: { location: 'https://other-host.com/page' },
        }),
      );

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com',
        prompt: 'test',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('REDIRECT DETECTED');
      expect(result.llmContent).toContain('https://other-host.com/page');
    });

    // 【補足】HTTP エラー（404 / 500）は二次モデルを呼ばずに即座に「HTTP ERROR」として返すこと（短絡 / short-circuit）。
    // エラーページを要約してもトークンの無駄なので。toolUseResult にはステータスコードも入る。
    it('should short-circuit 404 without calling the secondary model', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 404,
          statusText: 'Not Found',
          headers: { 'content-type': 'application/xml' },
          body: '<Error><Code>NoSuchKey</Code></Error>',
        }),
      );

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/missing',
        prompt: 'test',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('HTTP ERROR');
      expect(result.llmContent).toContain('404');
      expect(mockGenerateContent).not.toHaveBeenCalled();
      expect((result.toolUseResult as { code: number }).code).toBe(404);
    });

    it('should short-circuit 500 without calling the secondary model', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 500,
          statusText: 'Internal Server Error',
          headers: { 'content-type': 'text/html' },
          body: '<html>boom</html>',
        }),
      );

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/broken',
        prompt: 'test',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('HTTP ERROR');
      expect(result.llmContent).toContain('500');
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });

    // 【補足】エラー応答の本文を破棄する body.cancel() が reject しても、例外を漏らさず HTTP ERROR を返すこと。
    // 後始末処理の失敗で本来の結果が失われないようにするため。
    it('should not throw when body cancel rejects on a non-2xx response', async () => {
      const rejectingResponse = {
        ok: false,
        status: 404,
        statusText: 'Not Found',
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: async () => ({ done: true, value: undefined }),
            releaseLock: () => {},
            cancel: async () => {},
          }),
          cancel: () => Promise.reject(new Error('cancel failed')),
        } as unknown as ReadableStream,
        text: () => Promise.resolve(''),
      } as unknown as Response;
      mockFetchFn.mockResolvedValue(rejectingResponse);

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/missing',
        prompt: 'test',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('HTTP ERROR');
      expect(result.llmContent).toContain('404');
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });

    // 【補足】429（レート制限）の Retry-After ヘッダー（秒数形式）を「retry after N seconds」として LLM に伝えること。
    it('should pass through a numeric retry-after header', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after': '120' },
        }),
      );

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/rate-limited',
        prompt: 'test',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('retry after 120 seconds');
      expect(mockGenerateContent).not.toHaveBeenCalled();
    });

    // 【補足】Retry-After が日時形式の場合は、現在時刻との差を秒に換算すること。
    // vi.setSystemTime で現在時刻を固定し、ちょうど 60 秒後の日時を返させて検証している。
    it('should support an HTTP-date retry-after header', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2099-10-21T07:27:00.000Z'));
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 503,
          statusText: 'Service Unavailable',
          headers: { 'retry-after': 'Wed, 21 Oct 2099 07:28:00 GMT' },
        }),
      );

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/unavailable',
        prompt: 'test',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('retry after 60 seconds');
      vi.useRealTimers();
    });

    // 【補足】ブラウザを装わず、CLI 名/バージョンと連絡先 URL（+<公式サイト>）を含む User-Agent を送ること。
    // ボットであることを明示する一般的な礼儀（サイト管理者が識別・連絡できるように）。
    it('should send a non-browser User-Agent header', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'Content',
        }),
      );
      mockGenerateContent.mockResolvedValue('Processed');

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com',
        prompt: 'test',
      });
      await invocation.execute(new AbortController().signal);

      expect(mockFetchFn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'User-Agent': expect.stringContaining(`${BRAND_CLI_BIN}/`),
          }),
        }),
      );
      expect(mockFetchFn.mock.calls.at(-1)?.[1]?.headers?.['User-Agent']).toContain(
        `(+${BRAND_WEBSITE_URL})`,
      );
    });

    // 【補足】同一オリジン内のリダイレクト（301）は自動で追従し、fetch が 2 回呼ばれること。
    it('should follow same-origin redirects', async () => {
      // First call returns redirect to same origin
      // （1 回目の呼び出しは同一オリジンへのリダイレクトを返す）
      mockFetchFn
        .mockResolvedValueOnce(
          createMockResponse({
            status: 301,
            headers: { location: 'https://example.com/new-page' },
          }),
        )
        .mockResolvedValueOnce(
          createMockResponse({
            status: 200,
            headers: { 'content-type': 'text/plain' },
            body: 'Final content',
          }),
        );

      mockGenerateContent.mockResolvedValue('Processed final content');

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com/old-page',
        prompt: 'test',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('Processed final content');
      expect(mockFetchFn).toHaveBeenCalledTimes(2);
    });

    // 【補足】http:// の URL は https:// に昇格して取得すること（盗聴・改ざん対策）。
    it('should upgrade http to https', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'Content',
        }),
      );

      mockGenerateContent.mockResolvedValue('Processed');

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'http://example.com',
        prompt: 'test',
      });
      await invocation.execute(new AbortController().signal);

      // fetch should be called with https
      // （fetch は https の URL で呼ばれるはず）
      expect(mockFetchFn).toHaveBeenCalledWith(
        'https://example.com/',
        expect.any(Object),
      );
    });

    // 【補足】build() の検証をすり抜けた不正 URL でも、execute() がエラー結果を返して落ちないこと（多重防御）。
    it('should return error for invalid URL', async () => {
      const tool = new WebFetchTool(mockConfig);
      // Bypass validation to test execute error handling
      // （execute 側のエラー処理を試すため、build の検証を迂回する）
      // 【補足】tool['createInvocation'] のようにブラケット記法を使うと、protected メソッドにもテストからアクセスできる。
      const invocation = tool['createInvocation']({
        url: 'x',
        prompt: 'test',
      } as WebFetchToolParams);
      const result = await invocation.execute(new AbortController().signal);

      expect(result.error?.type).toBe(ToolErrorType.WEB_FETCH_PROCESSING_ERROR);
      expect(result.llmContent).toContain('Error');
    });

    // 【補足】ネットワークエラー時は WEB_FETCH_PROCESSING_ERROR とし、エラー内容を LLM と UI の両方に出すこと。
    it('should return error when fetch fails', async () => {
      mockFetchFn.mockRejectedValue(new Error('Network error'));

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com',
        prompt: 'test',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.error?.type).toBe(ToolErrorType.WEB_FETCH_PROCESSING_ERROR);
      expect(result.llmContent).toContain('Network error');
      expect(result.returnDisplay).toContain('Network error');
    });

    // 【補足】llms.txt（LLM 向けにサイトの目次を提供するテキスト形式の慣習）も通常のテキストとして要約・保存されること。
    it('summarizes a text/plain llms.txt and saves its source', async () => {
      mockGenerateContent.mockResolvedValue('index summary');
      const index =
        '# CLI\n\n- [Overview](https://docs.example.com/cli/overview.md)';
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: index,
        }),
      );

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://docs.example.com/cli/llms.txt',
        prompt: 'Find the overview page',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(await fs.readFile(sourcePath(result.llmContent), 'utf8')).toBe(
        index,
      );
      expect(mockGenerateContent).toHaveBeenCalledTimes(1);
    });

    // 【補足】同じ URL の 2 回目はキャッシュ（15 分有効の LRU）を使い fetch しないが、
    // プロンプトが違うので要約は毎回行うこと。
    it('should use cache for repeated requests', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'Cached content',
        }),
      );

      mockGenerateContent.mockResolvedValue('Processed');

      const tool = new WebFetchTool(mockConfig);

      // First request
      // （1 回目のリクエスト）
      const inv1 = tool.build({ url: 'https://example.com', prompt: 'test' });
      await inv1.execute(new AbortController().signal);

      // Second request — should hit cache
      // （2 回目のリクエスト。キャッシュにヒットするはず）
      const inv2 = tool.build({
        url: 'https://example.com',
        prompt: 'test again',
      });
      await inv2.execute(new AbortController().signal);

      // fetch should only be called once (second is cached)
      // （fetch は 1 回だけ。2 回目はキャッシュから）
      expect(mockFetchFn).toHaveBeenCalledTimes(1);
      // But generateContent should be called twice (processing still happens)
      // （ただし要約処理は毎回行うので、二次モデルは 2 回呼ばれる）
      expect(mockGenerateContent).toHaveBeenCalledTimes(2);
    });

    // 【補足】二次モデルが空文字を返した場合は「No response from model」と明示すること（空の結果を LLM に返さない）。
    it('should handle model returning empty response', async () => {
      mockFetchFn.mockResolvedValue(
        createMockResponse({
          status: 200,
          headers: { 'content-type': 'text/plain' },
          body: 'Some content',
        }),
      );

      mockGenerateContent.mockResolvedValue('');

      const tool = new WebFetchTool(mockConfig);
      const invocation = tool.build({
        url: 'https://example.com',
        prompt: 'test',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('No response from model');
    });
  });
});
