import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import type {
  DaemonEvent,
  DaemonSessionArtifact,
  SessionSource,
} from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Web Shell 上の PDF プレビュー（Chromium 内蔵 PDF ビューアを blob: URL の iframe で表示）を
// 実ブラウザで確かめる Playwright E2E テスト。PDF の入手経路ごとに検証する:
//   未送信の貼り付け添付 / 送信済みメッセージの添付 / ワークスペース上の成果物（artifact）と @ファイル参照 /
//   ファイルブラウザ（Files）での選択と単独タブ / URL 特殊文字（# ?）を含むパス / Sources（参照元）パネル
// 重要な不変条件: ワークスペースの PDF はバイナリ用 API（/file/bytes）でだけ読み、テキスト用 API（/file）は使わない。
// デーモンは utils/mockDaemon.ts のモックで、ファイル系 API は installPdfScenario() 内の page.route() で差し替える。
//
// Full Chromium includes the PDF viewer; headless-shell does not.
// 日本語訳: フル版の Chromium には PDF ビューアが含まれるが、headless-shell（軽量なヘッドレス版）には無い。
// 【補足】そのため channel: 'chromium' でフル版を使う。serviceWorkers: 'block' は Service Worker が
// リクエストを横取りして page.route() のモックをすり抜けるのを防ぐ設定【推測】。
test.use({ channel: 'chromium', serviceWorkers: 'block' });

// 【補足】開発サーバーのコンテンツセキュリティポリシー（CSP）が frame-src に blob: を許可しており、
// blob: URL の PDF を iframe に読み込んでも CSP 違反がコンソールに出ないことを検証する。
// 許可が無いと、すべての PDF プレビューが空白になる。
// 作成した Object URL は finally で revokeObjectURL し、メモリを解放する。
// 【補足】pdfBytes はこの describe より下で宣言された const だが、テスト本体が実行されるのはモジュール読み込み完了後なので参照できる。
test.describe('PDF attachment framing', () => {
  test('@smoke permits PDF blob frames under the development CSP', async ({
    page,
  }) => {
    const violations: string[] = [];
    page.on('console', (message) => {
      if (message.text().includes('Content Security Policy')) {
        violations.push(message.text());
      }
    });
    const response = await page.goto('/e2e/composer-layout-harness.html');
    expect(response?.headers()['content-security-policy']).toContain(
      'frame-src http: https: blob:;',
    );
    await page.setContent('<iframe title="PDF attachment"></iframe>');
    const url = await page.locator('iframe').evaluate((frame, base64) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const url = URL.createObjectURL(
        new Blob([bytes], { type: 'application/pdf' }),
      );
      (frame as HTMLIFrameElement).src = url;
      return url;
    }, pdfBytes.toString('base64'));
    try {
      await expect
        .poll(() => page.frames().some((frame) => frame.url() === url))
        .toBe(true);
      expect(
        violations.filter((message) => message.includes('frame-src')),
      ).toEqual([]);
    } finally {
      await page.evaluate((value) => URL.revokeObjectURL(value), url);
    }
  });
});

// 【補足】テスト用データ: pdfPath は拡張子が大文字（.PDF）のパスで、拡張子判定が大文字小文字を区別しないことも兼ねて確認する。
// pdfBytes は「PDF probe」と 1 ページだけ描かれた最小の PDF を base64 から復元した Buffer（Node.js のバイト列型）。
const PDF_MIME = 'application/pdf';
const pdfPath = 'report.PDF';
const pdfBytes = Buffer.from(
  'JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCAzMDAgMjAwXSAvQ29udGVudHMgNCAwIFIgL1Jlc291cmNlcyA8PCAvRm9udCA8PCAvRjEgNSAwIFIgPj4gPj4gPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0xlbmd0aCA0NCA+PgpzdHJlYW0KQlQgL0YxIDE4IFRmIDIwIDEwMCBUZCAoUERGIHByb2JlKSBUaiBFVAplbmRzdHJlYW0KZW5kb2JqCjUgMCBvYmoKPDwgL1R5cGUgL0ZvbnQgL1N1YnR5cGUgL1R5cGUxIC9CYXNlRm9udCAvSGVsdmV0aWNhID4+CmVuZG9iagp4cmVmCjAgNgowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMDkgMDAwMDAgbiAKMDAwMDAwMDA1OCAwMDAwMCBuIAowMDAwMDAwMTE1IDAwMDAwIG4gCjAwMDAwMDAyNDEgMDAwMDAgbiAKMDAwMDAwMDMzMSAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDYgL1Jvb3QgMSAwIFIgPj4Kc3RhcnR4cmVmCjQwMQolJUVPRgo=',
  'base64',
);

// 【補足】ツール（Artifact）がワークスペースに生成した PDF 成果物のメタデータ。session_artifacts 機能で成果物一覧に出る。
function pdfArtifact(): DaemonSessionArtifact {
  return {
    id: 'pdf-report',
    title: 'PDF report',
    kind: 'pdf',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    workspacePath: pdfPath,
    mimeType: PDF_MIME,
    retention: 'ephemeral',
    clientRetained: false,
    toolCallId: 'make-pdf',
    toolName: 'Artifact',
    createdAt: '2026-10-20T00:00:00Z',
    updatedAt: '2026-10-20T00:00:00Z',
  };
}

// 【補足】ユーザーメッセージ「@<パス>」を、ファイル参照の注釈（inputAnnotations の reference）付きで作る。
// 画面ではこの部分がクリック可能なファイル参照として描画され、クリックでプレビューが開く。
function pdfReference(workspacePath = pdfPath): DaemonEvent {
  const text = `@${workspacePath}`;
  return {
    id: 1,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text },
        _meta: {
          inputAnnotations: [
            {
              type: 'reference',
              start: 0,
              end: text.length,
              text,
              reference: {
                id: 'pdf-reference',
                kind: 'file',
                value: workspacePath,
                serialized: text,
                metadata: { fileKind: 'file' },
              },
            },
          ],
        },
      },
    },
  };
}

// 【補足】ワークスペースに workspacePath の PDF が 1 つだけある状態をモックする準備処理。差し替える API:
// - /list: ディレクトリ一覧。パスを '/' で分割し、要求された階層の要素 1 つだけを返す
// - /stat: ファイル情報 / /file/bytes: offset と maxBytes で切り出したバイト列（base64）を返し、読んだパスを byteReads に記録
// - /file: テキスト読み取り。PDF では呼ばれてはならないので 400 を返し、呼ばれたら textReads に記録
// - /session/*/attachments/*: 送信済み添付の取得。attachmentReads に記録
// 戻り値の open() でセッション画面を開き、各 *Reads 配列でテスト側が「どの API が呼ばれたか」を検証する。
//
// Simulated daemon responses exercise browser integration, not real filesystem operations.
// 日本語訳: 模擬デーモンの応答で検証するのはブラウザ側の統合動作であり、実際のファイルシステム操作ではない。
async function installPdfScenario(
  page: Page,
  info: TestInfo,
  scenario: WebShellDaemonScenario,
  workspacePath = pdfPath,
) {
  await page.setViewportSize({ width: 1500, height: 1000 });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  const byteReads: string[] = [];
  const textReads: string[] = [];
  const attachmentReads: string[] = [];
  await page.route('**/workspace/models', (route) =>
    route.fulfill({ json: { models: [] } }),
  );
  await page.route('**/list?*', (route) => {
    const directory =
      new URL(route.request().url()).searchParams.get('path') ?? '.';
    const parts = workspacePath.split('/');
    const index = directory === '.' ? 0 : directory.split('/').length;
    return route.fulfill({
      json: {
        kind: 'list',
        path: directory,
        truncated: false,
        entries: [
          {
            name: parts[index],
            kind: index === parts.length - 1 ? 'file' : 'directory',
            ignored: false,
          },
        ],
      },
    });
  });
  await page.route('**/stat?*', (route) =>
    route.fulfill({
      json: {
        kind: 'stat',
        path: workspacePath,
        type: 'file',
        sizeBytes: pdfBytes.length,
        modifiedMs: 1,
      },
    }),
  );
  await page.route('**/file/bytes?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    byteReads.push(params.get('path') ?? '');
    const offset = Number(params.get('offset') ?? 0);
    const chunk = pdfBytes.subarray(
      offset,
      offset + Number(params.get('maxBytes') ?? pdfBytes.length),
    );
    return route.fulfill({
      json: {
        path: params.get('path'),
        offset,
        sizeBytes: pdfBytes.length,
        returnedBytes: chunk.length,
        contentBase64: chunk.toString('base64'),
      },
    });
  });
  await page.route('**/file?*', (route) => {
    textReads.push(route.request().url());
    return route.fulfill({
      status: 400,
      json: { error: 'Binary files must use byte reads' },
    });
  });
  await page.route('**/session/*/attachments/*', (route) => {
    attachmentReads.push(route.request().url());
    return route.fulfill({ contentType: PDF_MIME, body: pdfBytes });
  });
  const open = async () => {
    await page.goto(`/session/${scenario.sessionId}?theme=dark&lang=en`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: scenario.sessionId,
        replayedCount: scenario.events.length,
      }),
    );
    await expect(
      page.locator('[data-web-shell-composer-editor] .cm-content'),
    ).toBeVisible();
  };
  return { open, byteReads, textReads, attachmentReads };
}

// 【補足】表示中のプレビュー iframe（src が blob:）の中に Chromium の PDF ビューア（chrome-extension:// のフレーム）が
// 読み込まれ、ページ数表示が「1」になる（＝PDF の解析・描画まで成功した）ことを確認してスクリーンショットを撮る。
// 単に iframe があるだけでなく、中身が本当に表示されたかまで確かめるための共通ヘルパー。
async function capturePdf(page: Page, info: TestInfo, label: string) {
  const iframe = page.locator('iframe[title^="Preview "]:visible');
  await expect(iframe).toBeVisible();
  await expect(iframe).toHaveAttribute('src', /^blob:/);
  const src = await iframe.getAttribute('src');
  const currentViewer = () =>
    page
      .frames()
      .find(
        (frame) =>
          frame.url().startsWith('chrome-extension://') &&
          frame.parentFrame()?.url() === src,
      );
  await expect.poll(() => Boolean(currentViewer())).toBe(true);
  const viewer = currentViewer()!;
  await expect(viewer.locator('viewer-page-selector #pagelength')).toHaveText(
    '1',
  );
  await page.screenshot({
    path: info.outputPath(`pdf-${label}-mock-daemon.png`),
    animations: 'disabled',
  });
}

// 【補足】入力欄に PDF ファイル（incoming.PDF）を貼り付け、添付カードをクリックしてプレビューを開く。
// mimeType を変えることで、MIME 型が汎用（application/octet-stream）でも拡張子で PDF と判定できるかを検証できる。
async function pastePdf(page: Page, mimeType = PDF_MIME) {
  await page.locator('[data-web-shell-composer-editor] .cm-content').evaluate(
    (element, file) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File(
          [Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0))],
          file.name,
          { type: file.mimeType },
        ),
      );
      element.dispatchEvent(
        new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: transfer,
        }),
      );
    },
    { base64: pdfBytes.toString('base64'), name: 'incoming.PDF', mimeType },
  );
  await page
    .locator('[data-web-shell-composer-attachments]')
    .getByRole('button')
    .filter({ hasText: 'incoming.PDF' })
    .first()
    .click();
}

// 【補足】未送信の添付はブラウザ内のデータだけでプレビューでき、デーモンの API（バイト読み・テキスト読み・添付取得）を
// 一切呼ばないことを検証する。
test('previews an unsent PDF attachment without workspace reads', async ({
  page,
}, info) => {
  const mock = await installPdfScenario(
    page,
    info,
    createWebShellDaemonScenario(),
  );
  await mock.open();
  await pastePdf(page);
  await capturePdf(page, info, 'attachment');
  expect(mock.byteReads).toEqual([]);
  expect(mock.textReads).toEqual([]);
  expect(mock.attachmentReads).toEqual([]);
});

// 【補足】MIME 型が application/octet-stream でも拡張子 .PDF から PDF と判定してプレビューできることを検証する。
test('previews a generic-MIME PDF attachment by its extension', async ({
  page,
}, info) => {
  const mock = await installPdfScenario(
    page,
    info,
    createWebShellDaemonScenario(),
  );
  await mock.open();
  await pastePdf(page, 'application/octet-stream');
  await capturePdf(page, info, 'generic-attachment');
  expect(mock.byteReads).toEqual([]);
  expect(mock.textReads).toEqual([]);
});

// 【補足】送信済みメッセージの PDF 添付（content.type='resource'）は、添付取得 API で 1 回だけ取り寄せて表示し、
// ワークスペースのファイル API は使わないことを検証する。
test('previews a persisted PDF attachment from its message', async ({
  page,
}, info) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Read this PDF', { id: 1 }),
      {
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'resource',
              attachmentId: 'incoming.PDF',
              mimeType: PDF_MIME,
              size: pdfBytes.length,
            },
          },
        },
      },
      assistantTextEvent('PDF attached.', { id: 3 }),
      turnCompleteEvent('incoming', { id: 4 }),
    ],
  });
  const mock = await installPdfScenario(page, info, scenario);
  await mock.open();
  await page
    .locator('[data-web-shell-user-files]')
    .getByRole('button', { name: /incoming.PDF/ })
    .click();
  await capturePdf(page, info, 'persisted-attachment');
  expect(mock.attachmentReads).toHaveLength(1);
  expect(mock.byteReads).toEqual([]);
  expect(mock.textReads).toEqual([]);
});

// 【補足】ワークスペース上の PDF を (1) 成果物リンク (2) ユーザーメッセージ内の @ファイル参照 の両方から開けること、
// ダウンロードした内容が元のバイト列と一致すること、読み取りはすべて /file/bytes（対象パスのみ）で
// テキスト読み取りが 0 件であることを検証する。page.waitForEvent('download') はクリック前に待機を仕掛けておくのがポイント。
test('previews workspace PDF artifacts and @file references using byte reads', async ({
  page,
}, info) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      pdfReference(),
      toolCallEvent('make-pdf', 'Artifact', { file_path: pdfPath }, { id: 2 }),
      assistantTextEvent('The PDF is ready.', { id: 3 }),
      turnCompleteEvent('pdf-report', { id: 4 }),
    ],
    artifacts: [pdfArtifact()],
  });
  scenario.capabilities.features.push('session_artifacts');
  const mock = await installPdfScenario(page, info, scenario);
  await mock.open();
  await page
    .locator(`[data-web-shell-message-list] [title="${pdfPath}"] > button`)
    .click();
  await capturePdf(page, info, 'artifact');
  const downloadPromise = page.waitForEvent('download');
  await page
    .getByRole('link', { name: /Download/ })
    .last()
    .click();
  const download = await downloadPromise;
  expect(await readFile((await download.path())!)).toEqual(pdfBytes);
  const reads = mock.byteReads.length;
  await page
    .locator('[data-web-shell-user-bubble]')
    .getByText(pdfPath, { exact: true })
    .click();
  await capturePdf(page, info, 'reference');
  await expect.poll(() => mock.byteReads.length).toBeGreaterThan(reads);
  expect(mock.byteReads.every((path) => path === pdfPath)).toBe(true);
  expect(mock.textReads).toEqual([]);
});

// 【補足】ファイルブラウザ（Files）で PDF を選ぶとその場でプレビューされ、右クリックメニューの「Preview」で
// 単独のタブとして開けること（ブラウザは閉じる）を検証する。
test('previews PDF selection in Files and opens its standalone tab', async ({
  page,
}, info) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Browse PDFs.', { id: 1 }),
      assistantTextEvent('Workspace ready.', { id: 2 }),
      turnCompleteEvent('files-ready', { id: 3 }),
    ],
  });
  const mock = await installPdfScenario(page, info, scenario);
  await mock.open();
  await page.getByTestId('chat-header-workspace').click();
  const browser = page.getByTestId('workspace-file-browser');
  const file = browser.getByRole('treeitem', { name: pdfPath, exact: true });
  await file.click();
  await capturePdf(page, info, 'files-selection');
  await file.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Preview', exact: true }).click();
  await expect(
    page.getByRole('tab', { name: pdfPath, exact: true }),
  ).toHaveCount(1);
  await expect(browser).toBeHidden();
  await capturePdf(page, info, 'files-tab');
  expect(mock.byteReads.every((path) => path === pdfPath)).toBe(true);
  expect(mock.textReads).toEqual([]);
});

// 【補足】ファイル名やディレクトリ名に URL で特別な意味を持つ文字（# はフラグメント、? はクエリの開始）や、
// 別の拡張子（.xlsx）を含むパスでも、文字どおりのパスとして扱われることを 5 パターンで検証する。
// URL への埋め込みでエスケープを忘れると、パスが途中で切れて別ファイル（または 404）になってしまう。
// 参照 → Files → 単独タブ → Sources（参照元パネル、session_sources 機能）の全経路でプレビューでき、
// バイト読みは常に正確なパスだけであることを確認する。
// 配列の entries() は [添字, 要素] の組を返すイテレータで、分割代入で index と workspacePath に受け取っている。
for (const [index, workspacePath] of [
  'reports/Q3#final.pdf',
  'reports/Q3?final.pdf',
  'reports#approved/report.pdf',
  'reports?approved/report.pdf',
  'reports.xlsx#approved/report.pdf',
].entries()) {
  test(`previews literal workspace PDF path ${index + 1}: ${workspacePath} across Files, references and Sources`, async ({
    page,
  }, info) => {
    const scenario = createWebShellDaemonScenario();
    const source: SessionSource = {
      id: 'a'.repeat(64),
      kind: 'file',
      title: 'PDF reference',
      workspaceCwd: scenario.workspaceCwd,
      locator: { type: 'workspace_file', workspacePath },
      createdAt: '2026-10-20T00:00:00Z',
      updatedAt: '2026-10-20T00:00:00Z',
    };
    scenario.events = [
      pdfReference(workspacePath),
      toolCallEvent(
        'register-pdf',
        'record_source',
        { title: source.title, locator: source.locator },
        {
          id: 2,
          rawOutput: { text: `Reference added: ${source.id}` },
        },
      ),
      assistantTextEvent('PDF source ready.', { id: 3 }),
      turnCompleteEvent('pdf-source', { id: 4 }),
    ];
    scenario.capabilities.features.push('session_sources');
    const mock = await installPdfScenario(page, info, scenario, workspacePath);
    await page.route('**/session/*/sources*', (route) =>
      route.fulfill({ json: { revision: 1, sources: [source] } }),
    );
    await mock.open();
    await page
      .locator('[data-web-shell-user-bubble]')
      .getByText(workspacePath, { exact: true })
      .click();
    await capturePdf(page, info, 'literal-reference');
    await page.getByTestId('chat-header-workspace').click();
    const browser = page.getByTestId('workspace-file-browser');
    const [directory, filename] = workspacePath.split('/');
    await browser
      .getByRole('treeitem', { name: directory, exact: true })
      .click();
    const file = browser.getByRole('treeitem', { name: filename, exact: true });
    await file.click();
    await capturePdf(page, info, 'literal-files');
    await file.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Preview', exact: true }).click();
    await expect(browser).toBeHidden();
    await expect(page.getByRole('tab', { selected: true })).toContainText(
      filename,
    );
    await capturePdf(page, info, 'literal-files-tab');
    await page.locator('[data-web-shell-turn-sources-trigger]').click();
    await page
      .locator('[data-web-shell-turn-sources]')
      .getByRole('button', { name: `Open source ${source.title}`, exact: true })
      .click();
    await capturePdf(page, info, 'literal-source');
    expect(mock.byteReads.length).toBeGreaterThan(0);
    expect(mock.byteReads.every((path) => path === workspacePath)).toBe(true);
    expect(mock.textReads).toEqual([]);
  });
}
