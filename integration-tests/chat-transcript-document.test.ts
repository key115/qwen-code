// 【補足】このファイルの役割: チャット履歴の HTML エクスポート（ExportTranscriptDocument）を実ブラウザ
// （Playwright の headless Chromium）で開き、「ブラウザゲート」として検証する統合テスト。
// HTML は文書データ（JSON）を <script id="transcript-document"> に埋め込み、描画は npm 公開版の
// レンダラー JS/CSS（unpkg CDN から取得、SRI で整合性固定）が行う。テストではネットワークを横取り（page.route）し、
// ローカルビルド済みのアセット（packages/web-templates/src/export-html/dist/）を返す。
// 検証観点: スキーマ上限と実行時上限の一致、最大サイズ文書の表示・検索・コピー・印刷と性能予算、
// 不正な文書や CDN 障害時の「安全側に倒れる（fail closed）」エラー表示、CSP による外部通信遮断、
// 秘密情報（CANARY）や追跡画像が出力に漏れないこと。
// 主な対象: packages/cli/src/ui/utils/export/export-transcript-document.ts と formatters/html.ts。
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { performance as nodePerformance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import {
  EXPORT_TRANSCRIPT_RENDERER_LIMITS,
  EXPORT_TRANSCRIPT_RENDERER_VERSION,
} from '@qwen-code/web-templates';
import {
  EXPORT_TRANSCRIPT_LIMITS_V1,
  createExportTranscriptDocumentV1,
  createExportTranscriptDocumentV2,
  type ExportTranscriptBlockV1,
  type ExportTranscriptDocumentV1,
} from '../packages/cli/src/ui/utils/export/export-transcript-document.js';
import {
  renderExportTranscriptDocumentToHtml,
  toHtml,
} from '../packages/cli/src/ui/utils/export/formatters/html.js';
import { escapeJsonForHtmlScriptData } from '../packages/cli/src/ui/utils/export/html-script-data.js';
import { documentExportBudgetMs } from './document-export-budget.js';
import { loadPublishedRendererAssets } from './published-renderer-assets.js';

// 【補足】レンダラーのバージョンは "x.y.z+ビルドハッシュ" 形式のため、'+' より前（npm の公開バージョン）で CDN URL を組み立てる。
// CANARY は「エクスポートされてはならない秘密」の目印。出力に含まれたら漏洩とみなす。
// MAX_DOCUMENT_DURATION_MS は環境変数で調整可能な性能予算（integration-tests/document-export-budget.ts）。
const RENDERER_VERSION = EXPORT_TRANSCRIPT_RENDERER_VERSION;
const RENDERER_URL = `https://unpkg.com/@qwen-code/qwen-code@${RENDERER_VERSION.split('+')[0]}/export-transcript-document.js`;
const RENDERER_CSS_URL = `https://unpkg.com/@qwen-code/qwen-code@${RENDERER_VERSION.split('+')[0]}/export-transcript-document.css`;
const EXPORTED_AT = '2026-08-16T01:00:00.000Z';
const CANARY = 'CHAT_TRANSCRIPT_TEST_SECRET_DO_NOT_EXPORT';
const MAX_DOCUMENT_DURATION_MS = documentExportBudgetMs(process.env);
const MAX_HEAP_DELTA_BYTES = 512 * 1024 * 1024;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = resolve(
  repoRoot,
  'integration-tests/fixtures/chat-transcript-contract/v1',
);

interface ExpectedNetwork {
  readonly unexpectedRequests: number;
  readonly cspViolations: number;
  readonly allowedImageSources: readonly string[];
}

// 【補足】CDN の代わりにブラウザへ返すローカルビルド済みレンダラー（JS/CSS）。事前に npm run build が必要。
const rendererAssetPath = resolve(
  repoRoot,
  'packages/web-templates/src/export-html/dist/export-transcript-document.js',
);
const rendererAsset = readFileSync(rendererAssetPath, 'utf8');
const rendererCssAssetPath = resolve(
  repoRoot,
  'packages/web-templates/src/export-html/dist/export-transcript-document.css',
);
const rendererCssAsset = readFileSync(rendererCssAssetPath, 'utf8');

const expectedNetwork = JSON.parse(
  readFileSync(
    resolve(fixtureRoot, 'cases/representative/expected-network.json'),
    'utf8',
  ),
) as ExpectedNetwork;

// 【補足】生成済み HTML 内の <script id="transcript-document"> の中身（文書 JSON の封筒 = envelope）を
// 任意の値に差し替える。正規の生成関数では作れない不正な文書をレンダラーに読ませるために使う。
// escapeJsonForHtmlScriptData で "</script>" 等をエスケープし、HTML 構造が壊れないようにしている。
function replaceDocumentEnvelope(html: string, value: unknown): string {
  const idIndex = html.indexOf('id="transcript-document"');
  const openTagEnd = html.indexOf('>', idIndex);
  const closeTagStart = html.indexOf('</script>', openTagEnd);
  if (idIndex === -1 || openTagEnd === -1 || closeTagStart === -1) {
    throw new Error('Transcript document envelope is missing from test HTML.');
  }
  return `${html.slice(0, openTagEnd + 1)}${escapeJsonForHtmlScriptData(
    JSON.stringify(value),
  )}${html.slice(closeTagStart)}`;
}

// 【補足】chat-records（セッション記録 JSONL の 1 行）を模した最小限のレコードを作るテスト用ファクトリ。
// parentUuid で前のレコードへ連結し、会話の木構造を表す。assistant 側の role は Gemini 形式の 'model'。
function record(
  uuid: string,
  parentUuid: string | null,
  type: 'user' | 'assistant',
  text: string,
): Record<string, unknown> {
  return {
    uuid,
    parentUuid,
    sessionId: 'synthetic-session',
    timestamp: '2026-08-16T00:00:00.000Z',
    cwd: '/workspace/project',
    version: 'test',
    type,
    message: {
      role: type === 'user' ? 'user' : 'model',
      parts: [{ text }],
    },
  };
}

// 【補足】上限ぎりぎりの「最大文書」を作る。
// 1. maxBlocks 件のレコード（各約 8KB）を生成し、先頭と末尾に検索用の目印（NEEDLE）を入れる。
// 2. メタデータに CANARY を仕込み、エクスポート時に除去されることを後で確認できるようにする。
// 3. 一部のブロック（10〜19 番）を思考・ツール・Mermaid/ECharts/数式入り本文・サブエージェント・
//    入れ子ツール・ユーザーシェル・差分などの多様な種類に差し替え、全描画経路を一度に通す。
function createMaximumDocument(): ExportTranscriptDocumentV1 {
  const records: Record<string, unknown>[] = [];
  for (
    let index = 0;
    index < EXPORT_TRANSCRIPT_LIMITS_V1.maxBlocks;
    index += 1
  ) {
    const uuid = `record-${index}`;
    const marker =
      index === 0
        ? 'FIRST_SEARCH_NEEDLE'
        : index === EXPORT_TRANSCRIPT_LIMITS_V1.maxBlocks - 1
          ? 'LAST_SEARCH_NEEDLE'
          : `block-${index}`;
    records.push(
      record(
        uuid,
        index === 0 ? null : `record-${index - 1}`,
        index % 2 === 0 ? 'user' : 'assistant',
        `${marker} ${'x'.repeat(7_950)}`,
      ),
    );
  }
  const document = createExportTranscriptDocumentV1(
    records,
    {
      startTime: '2026-08-16T00:00:00.000Z',
      metadata: {
        sessionId: `hidden-${CANARY}`,
        startTime: '2026-08-16T00:00:00.000Z',
        exportTime: EXPORTED_AT,
        cwd: '/workspace/project',
        gitRepo: 'qwen-code',
        gitBranch: 'contract-probe',
        model: 'synthetic-model',
        channel: 'cli',
        promptCount: 500,
        totalTokens: 1_000,
        filesWritten: 0,
        linesAdded: 0,
        linesRemoved: 0,
        uniqueFiles: [`/workspace/${CANARY}.ts`],
      },
    },
    { rendererVersion: RENDERER_VERSION, exportedAt: EXPORTED_AT },
  );
  const blocks: ExportTranscriptBlockV1[] = [...document.blocks];
  blocks[10] = {
    id: blocks[10]!.id,
    kind: 'thought',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    text: `DOCUMENT_THINKING_DETAIL ${'x'.repeat(7_950)}`,
    streaming: false,
  };
  blocks[11] = {
    id: blocks[11]!.id,
    kind: 'tool',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    toolCallId: 'tool-call-document',
    title: 'Document shell result',
    status: 'completed',
    toolName: 'shell',
    toolKind: 'execute',
    preview: { kind: 'command', command: 'printf document' },
    resultPreview: {
      kind: 'text',
      text: `DOCUMENT_TOOL_DETAIL ${'x'.repeat(7_950)}`,
    },
  };
  blocks[12] = {
    id: blocks[12]!.id,
    kind: 'assistant',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    text: [
      'DOCUMENT_RICH_CONTENT',
      '```mermaid',
      'graph TD; A[Export] --> B[Document]',
      '```',
      '```echarts',
      '{"title":{"text":"DOCUMENT_CHART_FALLBACK"},"series":[]}',
      '```',
      'Inline math: $E=mc^2$',
      'x'.repeat(7_800),
    ].join('\n'),
    streaming: false,
  };
  blocks[13] = {
    id: blocks[13]!.id,
    kind: 'tool',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    toolCallId: 'agent-document-1',
    title: 'Review export contract',
    status: 'cancelled',
    toolName: 'agent',
    toolKind: 'think',
    preview: {
      kind: 'subagent_delegation',
      agentName: 'reviewer',
      task: 'Review the document contract',
    },
  };
  blocks[14] = {
    id: blocks[14]!.id,
    kind: 'tool',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    toolCallId: 'nested-document-tool',
    title: 'Read nested evidence',
    status: 'completed',
    toolName: 'read',
    toolKind: 'read',
    preview: { kind: 'file_read', path: 'contract.md' },
    resultPreview: { kind: 'text', text: 'DOCUMENT_NESTED_TOOL_DETAIL' },
    parentToolCallId: 'agent-document-1',
    parentBlockId: blocks[13]!.id,
  };
  blocks[15] = {
    id: blocks[15]!.id,
    kind: 'assistant',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    text: 'DOCUMENT_SUBAGENT_STREAM',
    streaming: false,
    parentToolCallId: 'agent-document-1',
  };
  blocks[16] = {
    id: blocks[16]!.id,
    kind: 'tool',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    toolCallId: 'agent-document-2',
    title: 'Audit export security',
    status: 'completed',
    toolName: 'agent',
    toolKind: 'think',
    preview: {
      kind: 'subagent_delegation',
      agentName: 'security-reviewer',
      task: 'Audit the document security boundary',
    },
    resultPreview: {
      kind: 'text',
      text: ['DOCUMENT_SUBAGENT_RESULT', 'DOCUMENT_PARALLEL_AGENT_RESULT'].join(
        '\n',
      ),
    },
  };
  blocks[17] = {
    id: blocks[17]!.id,
    kind: 'user_shell',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    command: 'printf user-shell',
    cwd: 'project',
    text: `DOCUMENT_USER_SHELL_DETAIL ${'x'.repeat(7_900)}`,
  };
  blocks[19] = {
    id: blocks[19]!.id,
    kind: 'tool',
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
    toolCallId: 'diff-document',
    title: 'Document diff',
    status: 'completed',
    toolName: 'edit',
    toolKind: 'edit',
    preview: {
      kind: 'file_diff',
      path: 'document.ts',
      oldText: Array.from({ length: 180 }, (_, index) => `-old ${index}`).join(
        '\n',
      ),
      newText: [
        'DOCUMENT_DIFF_DETAIL',
        ...Array.from({ length: 180 }, (_, index) => `+new ${index}`),
      ].join('\n'),
    },
    resultPreview: { kind: 'text', text: 'Document diff completed' },
  };
  return { ...document, blocks };
}

// 【補足】ページの全リクエストを横取りする監視プローブ。
// レンダラー JS/CSS の CDN URL だけローカルアセットで応答し、それ以外はすべて遮断して「想定外リクエスト」として記録する。
// コンソールに出た CSP（Content Security Policy）違反メッセージも収集する。
// 戻り値の配列はテスト中に追記されていく（参照を返すため、後から中身を検査できる）。
async function installNetworkAndCspProbe(page: Page): Promise<{
  allowedScriptRequests: string[];
  allowedStyleRequests: string[];
  unexpectedRequests: string[];
  cspErrors: string[];
}> {
  const allowedScriptRequests: string[] = [];
  const allowedStyleRequests: string[] = [];
  const unexpectedRequests: string[] = [];
  const cspErrors: string[] = [];
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (url === RENDERER_URL) {
      allowedScriptRequests.push(url);
      await route.fulfill({
        body: rendererAsset,
        contentType: 'text/javascript',
        headers: { 'access-control-allow-origin': '*' },
      });
      return;
    }
    if (url === RENDERER_CSS_URL) {
      allowedStyleRequests.push(url);
      await route.fulfill({
        body: rendererCssAsset,
        contentType: 'text/css',
        headers: { 'access-control-allow-origin': '*' },
      });
      return;
    }
    unexpectedRequests.push(url);
    await route.abort('blockedbyclient');
  });
  page.on('console', (message) => {
    const text = message.text();
    if (/content security policy|refused to/i.test(text)) cspErrors.push(text);
  });
  return {
    allowedScriptRequests,
    allowedStyleRequests,
    unexpectedRequests,
    cspErrors,
  };
}

// 【補足】ページ内で外部への fetch を試み、securitypolicyviolation イベントの違反ディレクティブが
// 'connect-src' であることを確認する。つまり CSP が実際にブラウザで強制され、文書から外部通信できないことの証明。
// 2 秒以内に違反が観測されなければ失敗（Promise を reject）する。
async function expectConnectSrcCspEnforced(page: Page): Promise<void> {
  const directive = await page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const timeout = window.setTimeout(
          () => reject(new Error('CSP violation was not observed.')),
          2_000,
        );
        window.addEventListener(
          'securitypolicyviolation',
          (event) => {
            window.clearTimeout(timeout);
            resolve(event.violatedDirective);
          },
          { once: true },
        );
        void fetch('https://qwen-csp-probe.invalid/connect').catch(() => {});
      }),
  );
  expect(directive).toBe('connect-src');
}

describe('ExportTranscriptDocument browser gate', () => {
  let browser: Browser | undefined;

  // 【補足】テストが途中で失敗してもブラウザプロセスが残らないよう、各テスト後に必ず閉じる。
  afterEach(async () => {
    await browser?.close();
    browser = undefined;
  });

  // 【補足】JSON Schema（機械可読な上限）と実行時の上限定数（EXPORT_TRANSCRIPT_LIMITS_V1 / レンダラー側の上限）が
  // 一致していることを検証する。ラスター画像の base64 長（バイト数 / 3 * 4）や data: URL 接頭辞分、
  // 許可画像 MIME、さらにスキーマ全体で配列・整数・文字列すべてに上限があること（無制限入力の禁止）を確認する。
  it('keeps machine-readable schema limits aligned with runtime limits', () => {
    const schema = JSON.parse(
      readFileSync(
        resolve(
          repoRoot,
          'packages/cli/src/ui/utils/export/export-transcript-document-v1.schema.json',
        ),
        'utf8',
      ),
    ) as Record<string, unknown>;
    const properties = schema['properties'] as Record<string, unknown>;
    const blocks = properties['blocks'] as Record<string, unknown>;
    const definitions = schema['$defs'] as Record<string, unknown>;
    const rasterImage = definitions['rasterImage'] as Record<string, unknown>;
    const rasterProperties = rasterImage['properties'] as Record<
      string,
      unknown
    >;
    const rasterData = rasterProperties['data'] as Record<string, unknown>;
    const rasterMimeType = rasterProperties['mimeType'] as {
      enum: readonly string[];
    };
    const toolPreview = definitions['toolPreview'] as {
      oneOf: Array<Record<string, unknown>>;
    };
    const imageGeneration = toolPreview.oneOf.find(
      (entry) =>
        (
          (entry['properties'] as Record<string, unknown> | undefined)?.[
            'kind'
          ] as Record<string, unknown> | undefined
        )?.['const'] === 'image_generation',
    );
    const thumbnailUrl = (
      imageGeneration?.['properties'] as Record<string, unknown>
    )['thumbnailUrl'] as Record<string, unknown>;

    expect(blocks['maxItems']).toBe(EXPORT_TRANSCRIPT_LIMITS_V1.maxBlocks);
    expect(EXPORT_TRANSCRIPT_RENDERER_LIMITS).toEqual({
      maxBlocks: EXPORT_TRANSCRIPT_LIMITS_V1.maxBlocks,
      maxEnvelopeBytes: EXPORT_TRANSCRIPT_LIMITS_V1.maxEnvelopeBytes,
    });
    expect(rasterData['maxLength']).toBe(
      Math.ceil(EXPORT_TRANSCRIPT_LIMITS_V1.maxRasterBytes / 3) * 4,
    );
    expect(thumbnailUrl['maxLength']).toBe(
      Math.ceil(EXPORT_TRANSCRIPT_LIMITS_V1.maxRasterBytes / 3) * 4 + 23,
    );
    expect(rasterMimeType.enum.map((mimeType) => `data:${mimeType}`)).toEqual(
      expectedNetwork.allowedImageSources,
    );
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) visit(item);
        return;
      }
      if (!value || typeof value !== 'object') return;
      const entry = value as Record<string, unknown>;
      if (entry['type'] === 'array') {
        expect(Number(entry['maxItems'])).toBeLessThanOrEqual(
          EXPORT_TRANSCRIPT_LIMITS_V1.maxArrayLength,
        );
      }
      if (entry['type'] === 'integer') {
        expect(entry['maximum']).toBeDefined();
      }
      if (entry['type'] === 'string') {
        expect(Number(entry['maxLength'])).toBeGreaterThan(0);
        expect(Number(entry['maxLength'])).toBeLessThanOrEqual(
          EXPORT_TRANSCRIPT_LIMITS_V1.maxEnvelopeBytes,
        );
      }
      for (const child of Object.values(entry)) visit(child);
    };
    visit(schema);
  });

  // 【補足】最大文書を実ブラウザで開き、描画完了（body[data-render-complete="true"]）を待ってから、
  // 全展開/全折りたたみ/テーマ切替の操作、Mermaid がソース表示に退化し数式（KaTeX）は描画されること、
  // スタイルシート適用、全テキストの検索・選択コピー、max-height による切り詰めが無いこと、PDF 印刷、
  // 想定外通信・CSP 違反の件数、時間予算とヒープ増加量の上限を一括で検証する。
  // 第 3 引数はこのテスト専用のタイムアウト（性能予算 + 30 秒）。
  it(
    'opens, searches, copies, and prints the maximum document with its pinned npm runtime',
    async () => {
      const exportDocument = createMaximumDocument();
      const serialized = JSON.stringify(exportDocument);
      const html = renderExportTranscriptDocumentToHtml(exportDocument);
      expect(exportDocument.blocks).toHaveLength(
        EXPORT_TRANSCRIPT_LIMITS_V1.maxBlocks,
      );
      expect(exportDocument.metadata).toMatchObject({
        complete: true,
        truncated: false,
      });
      const envelopeBytes = new TextEncoder().encode(
        escapeJsonForHtmlScriptData(serialized),
      ).byteLength;
      expect(envelopeBytes).toBeLessThanOrEqual(
        EXPORT_TRANSCRIPT_LIMITS_V1.maxEnvelopeBytes,
      );
      expect(serialized).not.toContain(CANARY);

      browser = await chromium.launch({
        headless: true,
        args: ['--enable-precise-memory-info'],
      });
      const page = await browser.newPage();
      const probe = await installNetworkAndCspProbe(page);
      const startedAt = nodePerformance.now();
      const heapBefore = await page.evaluate(
        () =>
          (
            globalThis.performance as Performance & {
              memory?: { usedJSHeapSize: number };
            }
          ).memory?.usedJSHeapSize ?? 0,
      );

      await page.setContent(html, { waitUntil: 'load' });
      await expect
        .poll(() => page.locator('body').getAttribute('data-render-complete'))
        .toBe('true');
      expect(await page.locator('[data-document-metadata]').isVisible()).toBe(
        true,
      );
      const expandAll = page.locator('[data-document-expand-all]');
      const collapseAll = page.locator('[data-document-collapse-all]');
      const themeToggle = page.locator('[data-document-theme-toggle]');
      expect(await expandAll.isDisabled()).toBe(true);
      expect(await collapseAll.isEnabled()).toBe(true);
      expect(await themeToggle.isVisible()).toBe(true);
      await collapseAll.click();
      expect(await expandAll.isEnabled()).toBe(true);
      expect(await collapseAll.isDisabled()).toBe(true);
      await expandAll.click();
      expect(await expandAll.isDisabled()).toBe(true);
      await themeToggle.click();
      // `document-main.tsx` toggles `dark` and `light` on <html> mutually
      // exclusively, so the attribute is exactly one of them.
      //
      // 日本語
      // `document-main.tsx` は <html> の `dark` と `light` を排他的に切り替えるため、
      // class 属性はちょうどどちらか一方になる。
      await expect
        .poll(() => page.locator('html').getAttribute('class'))
        .toBe('light');
      // Since #11091 a document does not render diagrams: mermaid is stubbed out
      // of this bundle, and the fence degrades to its own source in a plain <pre>
      // so it stays readable, selectable and findable. Math is deliberately kept,
      // which is why `.katex` below still has to be there.
      //
      // 日本語
      // #11091 以降、文書は図を描画しない。mermaid はこのバンドルからスタブ化されて外されており、
      // コードフェンスは単純な <pre> 内のソース表示に退化するので、読む・選択する・検索することはできる。
      // 数式は意図的に残しているため、下の `.katex` は引き続き存在しなければならない。
      expect(await page.locator('div[class*="mermaidInline"]').count()).toBe(0);
      expect(
        await page.evaluate(() => globalThis.document.body.innerText),
      ).toContain('graph TD; A[Export] --> B[Document]');
      expect(await page.locator('.katex').count()).toBeGreaterThan(0);
      // Keep a smoke-check for the stylesheet link, while the KaTeX font-family
      // is the cascade oracle: that rule comes only from the split stylesheet.
      //
      // 日本語
      // スタイルシートの <link> については簡易確認（smoke check）にとどめ、本当に CSS が適用されたかの判定基準
      // （oracle）には KaTeX の font-family を使う。このルールは分離されたスタイルシートからしか来ないため。
      const styled = await page.evaluate(() => {
        const link = document.getElementById(
          'transcript-stylesheet',
        ) as HTMLLinkElement | null;
        const katex = document.querySelector('.katex');
        return {
          sheetLoaded: link !== null && link.sheet !== null,
          katexFontFamily: katex ? getComputedStyle(katex).fontFamily : '',
        };
      });
      expect(styled.sheetLoaded).toBe(true);
      expect(styled.katexFontFamily).toContain('KaTeX');
      expect(
        await page.locator('[data-agent-status]').count(),
      ).toBeGreaterThanOrEqual(2);
      const renderedItemCount = await page
        .locator('[data-message-row-key]')
        .count();
      expect(renderedItemCount).toBeGreaterThan(0);
      // 【補足】page.evaluate のコールバックはブラウザ内で実行される（Node 側の変数は参照できない）。
      // 本文全体を選択してコピー可能な文字数を測り、各目印テキストの有無と、
      // max-height で内容が切り詰められている要素（スクロールしないと見えない部分）を列挙して返す。
      const interaction = await page.evaluate(() => {
        const bodyText = globalThis.document.body.innerText;
        const range = globalThis.document.createRange();
        range.selectNodeContents(globalThis.document.body);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        const copiedLength = selection?.toString().length ?? 0;
        selection?.removeAllRanges();
        const clippedByMaxHeight = Array.from(
          globalThis.document.querySelectorAll<HTMLElement>('*'),
        )
          .filter((element) => {
            const style = getComputedStyle(element);
            return (
              style.display !== 'none' &&
              style.maxHeight !== 'none' &&
              element.scrollHeight > element.clientHeight + 1
            );
          })
          .map((element) => ({
            tag: element.tagName.toLowerCase(),
            className: element.className,
            maxHeight: getComputedStyle(element).maxHeight,
          }));
        return {
          firstFound: bodyText.includes('FIRST_SEARCH_NEEDLE'),
          lastFound: bodyText.includes('LAST_SEARCH_NEEDLE'),
          thinkingFound: bodyText.includes('DOCUMENT_THINKING_DETAIL'),
          toolFound: bodyText.includes('DOCUMENT_TOOL_DETAIL'),
          richFound: bodyText.includes('DOCUMENT_RICH_CONTENT'),
          chartFallbackFound: bodyText.includes('DOCUMENT_CHART_FALLBACK'),
          subagentResultFound: bodyText.includes('DOCUMENT_SUBAGENT_RESULT'),
          subagentStreamFound: bodyText.includes('DOCUMENT_SUBAGENT_STREAM'),
          nestedToolFound: bodyText.includes('DOCUMENT_NESTED_TOOL_DETAIL'),
          parallelAgentFound: bodyText.includes(
            'DOCUMENT_PARALLEL_AGENT_RESULT',
          ),
          userShellFound: bodyText.includes('DOCUMENT_USER_SHELL_DETAIL'),
          diffFound: bodyText.includes('DOCUMENT_DIFF_DETAIL'),
          copiedLength,
          clippedByMaxHeight,
        };
      });
      const pdf = await page.pdf({ printBackground: false });
      const heapAfter = await page.evaluate(
        () =>
          (
            globalThis.performance as Performance & {
              memory?: { usedJSHeapSize: number };
            }
          ).memory?.usedJSHeapSize ?? 0,
      );
      const durationMs = nodePerformance.now() - startedAt;

      expect(interaction).toMatchObject({
        firstFound: true,
        lastFound: true,
        thinkingFound: true,
        toolFound: true,
        richFound: true,
        chartFallbackFound: true,
        subagentResultFound: true,
        subagentStreamFound: true,
        nestedToolFound: true,
        parallelAgentFound: true,
        userShellFound: true,
        diffFound: true,
        clippedByMaxHeight: [],
      });
      expect(interaction.copiedLength).toBeGreaterThan(7_000_000);
      expect(pdf.byteLength).toBeGreaterThan(1_000);
      expect(probe.unexpectedRequests).toHaveLength(
        expectedNetwork.unexpectedRequests,
      );
      expect(probe.allowedScriptRequests).toEqual(
        expect.arrayContaining([RENDERER_URL]),
      );
      expect(probe.allowedStyleRequests).toEqual(
        expect.arrayContaining([RENDERER_CSS_URL]),
      );
      expect(probe.cspErrors, probe.cspErrors.join('\n')).toHaveLength(
        expectedNetwork.cspViolations,
      );
      // 【補足】タイムスタンプ 0 が UNIX エポック日付（1970-01-01 等）として表示されていないことを確認する。
      expect(await page.locator('body').innerText()).not.toMatch(
        /(?:1969-12-31|1970-01-01)/,
      );
      await expectConnectSrcCspEnforced(page);
      expect(durationMs).toBeLessThan(MAX_DOCUMENT_DURATION_MS);
      const heapDeltaBytes = Math.max(0, heapAfter - heapBefore);
      expect(heapDeltaBytes).toBeLessThan(MAX_HEAP_DELTA_BYTES);
      await page.close();
      await browser.close();
      browser = undefined;
    },
    MAX_DOCUMENT_DURATION_MS + 30_000,
  );

  // 【補足】互換性の無い文書（未知の rendererVersion、型の不正なメタデータ）を埋め込んだ場合に、
  // レンダラーが壊れた表示をせず、固定のエラーページ（role="alert"、data-render-complete="error"）を出すことを検証する。
  it('renders a stable error page for incompatible document envelopes', async () => {
    const document = createExportTranscriptDocumentV1(
      [record('error-probe', null, 'user', 'Error probe')],
      {
        startTime: '2026-08-16T00:00:00.000Z',
        metadata: {
          sessionId: 'error-probe',
          startTime: '2026-08-16T00:00:00.000Z',
          exportTime: EXPORTED_AT,
          cwd: '/workspace/project',
          promptCount: 1,
          uniqueFiles: [],
        },
      },
      { rendererVersion: RENDERER_VERSION, exportedAt: EXPORTED_AT },
    );
    const html = renderExportTranscriptDocumentToHtml(document);
    const invalidDocuments = [
      { ...document, rendererVersion: 'incompatible-renderer' },
      {
        ...document,
        metadata: { ...document.metadata, title: { invalid: true } },
      },
    ];

    browser = await chromium.launch({ headless: true });
    for (const invalidDocument of invalidDocuments) {
      const page = await browser.newPage();
      const probe = await installNetworkAndCspProbe(page);
      await page.setContent(replaceDocumentEnvelope(html, invalidDocument), {
        waitUntil: 'load',
      });
      await expect
        .poll(() => page.locator('body').getAttribute('data-render-complete'))
        .toBe('error');
      expect(await page.getByRole('alert').textContent()).toContain(
        'Unable to open this chat export',
      );
      expect(probe.allowedScriptRequests).toEqual([RENDERER_URL]);
      expect(probe.allowedStyleRequests).toEqual([RENDERER_CSS_URL]);
      expect(probe.unexpectedRequests).toHaveLength(
        expectedNetwork.unexpectedRequests,
      );
      expect(probe.cspErrors, probe.cspErrors.join('\n')).toHaveLength(
        expectedNetwork.cspViolations,
      );
      await page.close();
    }
  });

  // 【補足】スキーマ V2 では cron（/loop 等の自動トリガー）由来のユーザーメッセージに meta が付く。
  // 正しい V2 文書が自動トリガー用のカードとして 1 件描画され、要約と指示文が表示されることを検証する。
  it('renders valid Cron metadata in a V2 document', async () => {
    const prompt = '/loop 60 seconds: continue with verified metadata';
    const document = createExportTranscriptDocumentV2(
      [
        {
          ...record('valid-cron-metadata', null, 'user', prompt),
          subtype: 'cron',
          systemPayload: { displayText: prompt },
        },
      ],
      {
        startTime: '2026-08-16T00:00:00.000Z',
        metadata: {
          sessionId: 'valid-cron-metadata',
          startTime: '2026-08-16T00:00:00.000Z',
          exportTime: EXPORTED_AT,
          cwd: '/workspace/project',
          promptCount: 1,
          uniqueFiles: [],
        },
      },
      { rendererVersion: RENDERER_VERSION, exportedAt: EXPORTED_AT },
    );
    const html = renderExportTranscriptDocumentToHtml(document);
    expect(html).toContain('"schemaVersion":2');

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const probe = await installNetworkAndCspProbe(page);
    await page.setContent(html, { waitUntil: 'load' });
    await expect
      .poll(() => page.locator('body').getAttribute('data-render-complete'))
      .toBe('true');
    const card = page.locator('[data-web-shell-automatic-trigger-message]');
    expect(await card.count()).toBe(1);
    expect(
      await card
        .locator('[data-web-shell-automatic-trigger-summary]')
        .textContent(),
    ).toBe(prompt);
    const instructions = card.locator(
      '[data-web-shell-automatic-trigger-instructions]',
    );
    expect(await instructions.isVisible()).toBe(true);
    expect(await instructions.innerText()).toBe(prompt);
    expect(probe.allowedScriptRequests).toEqual([RENDERER_URL]);
    expect(probe.allowedStyleRequests).toEqual([RENDERER_CSS_URL]);
    expect(probe.unexpectedRequests).toHaveLength(
      expectedNetwork.unexpectedRequests,
    );
    expect(probe.cspErrors, probe.cspErrors.join('\n')).toHaveLength(
      expectedNetwork.cspViolations,
    );
    await page.close();
    await browser.close();
    browser = undefined;
  });

  // 【補足】後方互換性の検証。V2 導入前に公開された旧レンダラー（0.28.3）を npm から取得し、
  // バイト数と SHA-384（SRI 形式）で固定された中身であることを確認したうえで、
  // V1 文書は通常どおり開け、V2 文書は（未知のスキーマとして）エラーページで拒否されることを確かめる。
  // 古い HTML を新しい文書で誤って開かせない「前方非互換を安全側に倒す」設計の確認。
  it('opens V1 and rejects V2 with the pinned pre-V2 public renderer', async () => {
    const legacyVersion = '0.28.3';
    const legacyIdentity = legacyVersion + '+88485ce86a090982';
    const legacyBase = `https://unpkg.com/@qwen-code/qwen-code@${legacyVersion}/`;
    const legacyAssets = [
      {
        file: 'export-transcript-document.js',
        integrity:
          'sha384-RmZTu+dlEMG0jEt1MPe6uwIFPUR0wy3BVWW/vf8HIJwf0DvYK5GVg9c8F+mo3xei',
        bytes: 2_149_861,
      },
      {
        file: 'export-transcript-document.css',
        integrity:
          'sha384-1b7aeIUXXz756dLmrlvZotdgyGVkZgJTxDJSHyrGt+l87CPiuPqosQM4Uz7dElT7',
        bytes: 2_426_053,
      },
    ].map((asset) => ({ ...asset, url: legacyBase + asset.file }));
    const publishedAssets = await loadPublishedRendererAssets({
      packageName: '@qwen-code/qwen-code',
      version: legacyVersion,
      assets: legacyAssets,
    });
    // Every source must match the same pinned bytes before Chromium uses them.
    // どの取得元から得たアセットも、Chromium に使わせる前に固定されたバイト列と一致しなければならない。
    legacyAssets.forEach(({ url, integrity, bytes }, index) => {
      const asset = publishedAssets[index]!;
      expect(asset.byteLength, url).toBe(bytes);
      expect(
        `sha384-${createHash('sha384').update(asset).digest('base64')}`,
        url,
      ).toBe(integrity);
    });

    const prompt = '/loop 60 seconds: preserve this V1 instruction';
    const cronRecord = {
      ...record('legacy-cron', null, 'user', prompt),
      subtype: 'cron',
      systemPayload: { displayText: prompt },
    };
    const sessionData = {
      startTime: '2026-08-16T00:00:00.000Z',
      metadata: {
        sessionId: 'legacy-cron',
        startTime: '2026-08-16T00:00:00.000Z',
        exportTime: EXPORTED_AT,
        cwd: '/workspace/project',
        promptCount: 1,
        uniqueFiles: [],
      },
    };
    const options = {
      rendererVersion: RENDERER_VERSION,
      exportedAt: EXPORTED_AT,
    };
    const documents = [
      createExportTranscriptDocumentV1([cronRecord], sessionData, options),
      createExportTranscriptDocumentV2([cronRecord], sessionData, options),
    ];
    expect(documents[0].blocks[0]).not.toHaveProperty('meta');
    expect(documents[1].blocks[0]).toMatchObject({
      kind: 'user',
      meta: { source: 'cron' },
    });

    const currentRendererIntegrity = `sha384-${createHash('sha384').update(rendererAsset).digest('base64')}`;
    const currentCssIntegrity = `sha384-${createHash('sha384').update(rendererCssAsset).digest('base64')}`;
    browser = await chromium.launch({ headless: true });
    for (const document of documents) {
      const page = await browser.newPage();
      await page.route('**/*', async (route) => {
        const index = legacyAssets.findIndex(
          ({ url }) => route.request().url() === url,
        );
        if (index === -1) {
          await route.abort('blockedbyclient');
          return;
        }
        await route.fulfill({
          body: publishedAssets[index],
          contentType: index === 0 ? 'text/javascript' : 'text/css',
          headers: { 'access-control-allow-origin': '*' },
        });
      });
      // 【補足】現行版で生成した HTML の rendererVersion・CDN URL・SRI ハッシュを旧版のものに書き換え、
      // 「旧レンダラーを参照する HTML」を擬似的に作る。
      let html = renderExportTranscriptDocumentToHtml(document);
      html = replaceDocumentEnvelope(html, {
        ...document,
        rendererVersion: legacyIdentity,
      })
        .replaceAll(RENDERER_URL, legacyAssets[0]!.url)
        .replaceAll(RENDERER_CSS_URL, legacyAssets[1]!.url)
        .replaceAll(currentRendererIntegrity, legacyAssets[0]!.integrity)
        .replaceAll(currentCssIntegrity, legacyAssets[1]!.integrity);
      await page.setContent(html, { waitUntil: 'load' });
      if (document.schemaVersion === 1) {
        await expect
          .poll(() => page.locator('body').getAttribute('data-render-complete'))
          .toBe('true');
        expect(await page.locator('body').innerText()).toContain(prompt);
        expect(
          await page
            .locator('[data-web-shell-automatic-trigger-message]')
            .count(),
        ).toBe(0);
      } else {
        await expect
          .poll(() => page.locator('body').getAttribute('data-render-complete'))
          .toBe('error');
        expect(await page.getByRole('alert').textContent()).toContain(
          'Unable to open this chat export',
        );
        expect(await page.locator('body').innerText()).not.toContain(prompt);
      }
      await page.close();
    }
    await browser.close();
    browser = undefined;
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest に相当）。各ケースで不正な meta や
  // 未対応の schemaVersion を文書に注入し、静的な文書リーダーがエラーページで拒否することを検証する。
  // テスト名の $caseName はケースオブジェクトの値で置換される。
  it.each([
    {
      caseName: 'V1 with injected cron metadata',
      schemaVersion: 1,
      meta: { source: 'cron' },
    },
    {
      caseName: 'V2 with a non-canonical source',
      schemaVersion: 2,
      meta: { source: 'loop' },
    },
    {
      caseName: 'V2 with extra user metadata',
      schemaVersion: 2,
      meta: { source: 'cron', additionalKey: 'not-allowed' },
    },
    {
      caseName: 'V2 with metadata on an assistant block',
      schemaVersion: 2,
      meta: { source: 'cron' },
      metaIndex: 1,
    },
    {
      caseName: 'an unsupported schema version',
      schemaVersion: 3,
      meta: { source: 'cron' },
    },
  ])(
    'rejects $caseName from a static document reader',
    async ({ schemaVersion, meta, metaIndex = 0 }) => {
      const document = createExportTranscriptDocumentV1(
        [
          record('metadata-error', null, 'user', 'Untrusted metadata marker'),
          record(
            'assistant-marker',
            'metadata-error',
            'assistant',
            'Assistant metadata marker',
          ),
        ],
        {
          startTime: '2026-08-16T00:00:00.000Z',
          metadata: {
            sessionId: 'metadata-error',
            startTime: '2026-08-16T00:00:00.000Z',
            exportTime: EXPORTED_AT,
            cwd: '/workspace/project',
            promptCount: 1,
            uniqueFiles: [],
          },
        },
        { rendererVersion: RENDERER_VERSION, exportedAt: EXPORTED_AT },
      );
      expect(document.blocks.map(({ kind }) => kind)).toEqual([
        'user',
        'assistant',
      ]);
      const invalidDocument = {
        ...document,
        schemaVersion,
        blocks: document.blocks.map((block, index) =>
          index === metaIndex ? { ...block, meta } : block,
        ),
      };
      const html = replaceDocumentEnvelope(
        renderExportTranscriptDocumentToHtml(document),
        invalidDocument,
      );

      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      const probe = await installNetworkAndCspProbe(page);
      await page.setContent(html, { waitUntil: 'load' });
      await expect
        .poll(() => page.locator('body').getAttribute('data-render-complete'))
        .toBe('error');
      expect(await page.getByRole('alert').textContent()).toContain(
        'Unable to open this chat export',
      );
      expect(probe.allowedScriptRequests).toEqual([RENDERER_URL]);
      expect(probe.allowedStyleRequests).toEqual([RENDERER_CSS_URL]);
      expect(probe.unexpectedRequests).toHaveLength(
        expectedNetwork.unexpectedRequests,
      );
      expect(probe.cspErrors, probe.cspErrors.join('\n')).toHaveLength(
        expectedNetwork.cspViolations,
      );
      await page.close();
      await browser.close();
      browser = undefined;
    },
  );

  // 【補足】レンダラー JS が取得できない（null → 遮断）場合と、中身が改ざんされている場合
  // （SRI の integrity 不一致でブラウザが実行を拒否）の両方で、文書がエラー表示に倒れることを検証する。
  it('fails closed when the CDN renderer is unavailable or fails integrity', async () => {
    const document = createExportTranscriptDocumentV1(
      [record('cdn-error', null, 'user', 'CDN error probe')],
      {
        startTime: '2026-08-16T00:00:00.000Z',
        metadata: {
          sessionId: 'cdn-error',
          startTime: '2026-08-16T00:00:00.000Z',
          exportTime: EXPORTED_AT,
          cwd: '/workspace/project',
          promptCount: 1,
          uniqueFiles: [],
        },
      },
      { rendererVersion: RENDERER_VERSION, exportedAt: EXPORTED_AT },
    );

    browser = await chromium.launch({ headless: true });
    for (const rendererBody of [null, 'throw new Error("broken renderer");']) {
      const page = await browser.newPage();
      await page.route('**/*', async (route) => {
        const url = route.request().url();
        if (url === RENDERER_CSS_URL) {
          await route.fulfill({
            body: rendererCssAsset,
            contentType: 'text/css',
            headers: { 'access-control-allow-origin': '*' },
          });
        } else if (rendererBody && url === RENDERER_URL) {
          await route.fulfill({
            body: rendererBody,
            contentType: 'text/javascript',
            headers: { 'access-control-allow-origin': '*' },
          });
        } else {
          await route.abort('blockedbyclient');
        }
      });
      await page.setContent(renderExportTranscriptDocumentToHtml(document), {
        waitUntil: 'load',
      });
      await expect
        .poll(() => page.locator('body').getAttribute('data-render-complete'))
        .toBe('error');
      expect(await page.getByRole('alert').textContent()).toContain(
        'published renderer or stylesheet',
      );
      await page.close();
    }
  });

  it('fails closed when the CDN stylesheet is unavailable', async () => {
    const document = createExportTranscriptDocumentV1(
      [record('css-error', null, 'user', 'CSS error probe')],
      {
        startTime: '2026-08-16T00:00:00.000Z',
        metadata: {
          sessionId: 'css-error',
          startTime: '2026-08-16T00:00:00.000Z',
          exportTime: EXPORTED_AT,
          cwd: '/workspace/project',
          promptCount: 1,
          uniqueFiles: [],
        },
      },
      { rendererVersion: RENDERER_VERSION, exportedAt: EXPORTED_AT },
    );

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    // The renderer loads, but the stylesheet request is refused — the document
    // must fail closed exactly as it does when the renderer is missing.
    // レンダラーは読み込めるがスタイルシートのリクエストは拒否される。この場合も、
    // レンダラーが無いときとまったく同じように文書は安全側に倒れて（fail closed）エラーにならなければならない。
    await page.route('**/*', async (route) => {
      if (route.request().url() === RENDERER_URL) {
        await route.fulfill({
          body: rendererAsset,
          contentType: 'text/javascript',
          headers: { 'access-control-allow-origin': '*' },
        });
      } else {
        await route.abort('blockedbyclient');
      }
    });
    await page.setContent(renderExportTranscriptDocumentToHtml(document), {
      waitUntil: 'load',
    });
    await expect
      .poll(() => page.locator('body').getAttribute('data-render-complete'))
      .toBe('error');
    expect(await page.getByRole('alert').textContent()).toContain(
      'published renderer or stylesheet',
    );
    await page.close();
  });

  // 【補足】実際の HTML エクスポート入口 toHtml() を通した end-to-end の安全性検証。
  // 外部画像（追跡ピクセル）は "[image omitted: …]" に置換され URL 自体が HTML に残らないこと、
  // data: URL の画像だけは表示されること、本文中の "</script>" が HTML を壊さないこと、
  // CANARY（rawInput やセッション ID に仕込んだ秘密）が出力されないこと、
  // CSP で connect/object/frame/media が 'none' に制限されていることを確認する。
  it('runs the real HTML export entry point with its pinned npm runtime', async () => {
    const records = [
      {
        ...record(
          'remote-image',
          null,
          'assistant',
          [
            '![tracking](https://example.invalid/track.png)',
            '[![nested-tracking](https://example.invalid/nested-track.png?u=victim)](https://example.com)',
            '![inline-safe](data:image/png;base64,iVBORw0KGgo=)',
            'Literal closing tag: </script>',
          ].join('\n'),
        ),
        rawInput: CANARY,
      },
    ];
    const sessionData = {
      sessionId: CANARY,
      startTime: '2026-08-16T00:00:00.000Z',
      messages: [],
      metadata: {
        sessionId: CANARY,
        startTime: '2026-08-16T00:00:00.000Z',
        exportTime: EXPORTED_AT,
        cwd: '/workspace/project',
        gitRepo: 'qwen-code',
        gitBranch: 'contract-probe',
        model: 'synthetic-model',
        channel: 'cli',
        promptCount: 1,
        totalTokens: 1,
        filesWritten: 0,
        linesAdded: 0,
        linesRemoved: 0,
        uniqueFiles: [CANARY],
      },
    };
    const html = toHtml(sessionData, records);

    expect(html).not.toContain('https://example.invalid');
    expect(html).not.toContain(CANARY);
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain("object-src 'none'");
    expect(html).toContain("frame-src 'none'");
    expect(html).toContain("media-src 'none'");

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const probe = await installNetworkAndCspProbe(page);
    await page.setContent(html, { waitUntil: 'load' });
    await expect
      .poll(() => page.locator('body').getAttribute('data-render-complete'))
      .toBe('true');
    expect(await page.locator('body').innerText()).toContain(
      '[image omitted: tracking]',
    );
    expect(await page.locator('body').innerText()).toContain(
      '[image omitted: nested-tracking]',
    );
    expect(await page.locator('body').innerText()).toContain(
      'Literal closing tag: </script>',
    );
    expect(
      await page.locator('img[alt="inline-safe"]').getAttribute('src'),
    ).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(probe.unexpectedRequests).toHaveLength(
      expectedNetwork.unexpectedRequests,
    );
    expect(probe.allowedScriptRequests).toEqual([RENDERER_URL]);
    expect(probe.allowedStyleRequests).toEqual([RENDERER_CSS_URL]);
    expect(probe.cspErrors, probe.cspErrors.join('\n')).toHaveLength(
      expectedNetwork.cspViolations,
    );
    expect(await page.locator('body').innerText()).not.toMatch(
      /(?:1969-12-31|1970-01-01)/,
    );
    await expectConnectSrcCspEnforced(page);
    await page.close();
    await browser.close();
    browser = undefined;
  });
});
