import { expect, test, type Page, type TestInfo } from '@playwright/test';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { readFile } from 'node:fs/promises';
import type { DaemonEvent, DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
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

// 【補足】このファイルの役割: Web Shell の Excel（.xlsx）プレビュー機能の Playwright E2E テスト。
// エージェントが生成した成果物（artifact）、@ファイル参照、貼り付けた未送信の添付（Blob）、
// 保存済み添付の各経路から .xlsx を開き、右パネルのプレビュー（[data-web-shell-excel-preview]）が
// 書式・結合セル・仮想スクロール・シートタブ・サイズ制限・失敗時のダウンロード退避を
// 正しく扱うことを検証する。テスト用ブックは exceljs で動的に生成し、壊れた XML は jszip で直接改変する。
// daemon は ./utils/mockDaemon.ts の installMockDaemon() でモックし、ファイル読み取り API は
// 下の install() で page.route() により横取りしている。
// 【補足】プレビュー本体（SpreadsheetPreview）と解析用 Web Worker（excel-preview.worker）は
// 遅延読み込み（lazy loading）される設計で、最初のテストでは「開くまで読み込まれない」ことも確認する。

// Production's asset service worker would bypass the network failure mocks.
// 本番ビルドのアセット用 Service Worker が有効だと、ネットワーク失敗を模擬するモック（page.route）を
// すり抜けてしまうため、Service Worker をブロックする。
test.use({ serviceWorkers: 'block' });

const MIME =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const previewSelector = '[data-web-shell-excel-preview]';
const workbookPath = 'reports/quarterly.xlsx';

// 【補足】プレビュー検証用の .xlsx バイト列を生成する。1 つのブックに以下を詰め込んでいる:
//   - Quarterly シート: 通貨（¥）/ パーセント / ゼロ埋め / 日付の数値書式、キャッシュ済み数式（結果 0）、
//     未計算の数式（→「Not calculated」表示）、エラー値 #DIV/0!、HTML 風文字列（XSS 対策の確認用）、
//     A10:C10 の結合セル、文字色・背景色の指定、仮想スクロール確認用の 105 行目までのデータ
//   - Details シート: 2 枚目のシート切り替え確認用
//   - Empty シート: 空シート表示（"This worksheet is empty."）確認用
//   - Limited シート: AX2001 の遠いセルにより「プレビュー範囲制限」表示を発生させる
async function workbookBytes(): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Quarterly');
  sheet.addRow(['Metric', 'Value', 'Notes']);
  sheet.addRow(['Revenue', 1234.5, 'Saved report']);
  sheet.getCell('B2').numFmt = '"¥"#,##0.00';
  sheet.addRow(['Margin', 0.125]);
  sheet.getCell('B3').numFmt = '0.00%';
  sheet.addRow(['Identifier', 123]);
  sheet.getCell('B4').numFmt = '000000';
  sheet.addRow(['Date', new Date('2026-10-08T00:00:00Z')]);
  sheet.getCell('B5').numFmt = 'yyyy-mm-dd';
  sheet.addRow(['Cached zero', { formula: '1-1', result: 0 }]);
  sheet.addRow(['Pending formula', { formula: 'SUM(B2:B3)' }]);
  sheet.addRow(['Error', { error: '#DIV/0!' }]);
  sheet.addRow(['Literal HTML', '<img src=x onerror=alert(1)>']);
  sheet.mergeCells('A10:C10');
  sheet.getCell('A10').value = 'Merged report note';
  sheet.getCell('A1').font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getCell('B1').font = { color: { argb: 'FF000000' } };
  sheet.getCell('C1').font = { bold: true };
  sheet.getCell('C1').fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF000000' },
  };
  sheet.getCell('A1').fill = {
    type: 'pattern',
    pattern: 'solid',
    fgColor: { argb: 'FF245B91' },
  };
  for (let row = 11; row <= 105; row++)
    sheet.getCell(row, 1).value = `Row ${row}`;
  workbook.addWorksheet('Details').addRow(['Second worksheet', 'Verified']);
  workbook.addWorksheet('Empty');
  const limited = workbook.addWorksheet('Limited');
  limited.getCell('A1').value = 'Visible limit marker';
  limited.getCell('AX2001').value = 'Outside preview limit';
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

// 【補足】daemon が返すセッション成果物（artifact）のモック。workspace 内の reports/quarterly.xlsx を
// ツール（toolCallId: make-workbook）が生成した文書として表す。メッセージ一覧に成果物カードを出すために使う。
function artifact(): DaemonSessionArtifact {
  return {
    id: 'excel-report',
    title: 'Quarterly workbook',
    kind: 'document',
    storage: 'workspace',
    source: 'tool',
    status: 'available',
    workspacePath: workbookPath,
    mimeType: MIME,
    retention: 'ephemeral',
    clientRetained: false,
    toolCallId: 'make-workbook',
    toolName: 'Artifact',
    createdAt: '2026-10-08T00:00:00Z',
    updatedAt: '2026-10-08T00:00:00Z',
  };
}

// 【補足】ユーザーメッセージ内の「@reports/quarterly.xlsx」というファイル参照を表す SSE イベントを作る。
// _meta.inputAnnotations で本文の 0〜末尾がファイル参照であることを示し、UI 上でクリック可能な
// 参照チップとして描画させる（ユーザーの吹き出しからプレビューを開く経路の検証に使う）。
function referenceEvent(): DaemonEvent {
  const text = `@${workbookPath}`;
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
                id: 'excel-reference',
                kind: 'file',
                value: workbookPath,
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

// 【補足】モック daemon をインストールし、ファイル読み取り系 API を page.route() で横取りする共通準備関数。
//   - /stat: ファイル種別とサイズを返す
//   - /file/bytes: offset / maxBytes に従って bytes の一部を base64 で返す（分割読み取りの再現）。
//     読まれたパスを byteReads に記録する
//   - /file（テキスト読み取り）: バイナリは byte 読み取りを使うべきなので 400 を返し、textReads に記録する
//     （テキスト API が呼ばれていないことを後で検証するための罠）
//   - /session/*/attachments/*: 保存済み添付の実体を返し、attachmentReads に記録する
//   - /session/*/attachments: 添付一覧として incoming.xlsx を返す
// 戻り値の open() はセッション画面を開き、SSE 接続後に replayComplete を送って入力欄の表示まで待つ。
async function install(
  page: Page,
  info: TestInfo,
  scenario: WebShellDaemonScenario,
  bytes: Buffer,
) {
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  const byteReads: string[] = [];
  const textReads: string[] = [];
  const attachmentReads: string[] = [];
  await page.route('**/workspace/models', (route) =>
    route.fulfill({ json: { models: [] } }),
  );
  await page.route('**/stat?*', (route) =>
    route.fulfill({
      json: {
        type: 'file',
        sizeBytes: bytes.length,
        modifiedMs: 1,
      },
    }),
  );
  await page.route('**/file/bytes?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    byteReads.push(params.get('path') ?? '');
    const offset = Number(params.get('offset') ?? 0);
    const chunk = bytes.subarray(
      offset,
      offset + Number(params.get('maxBytes') ?? bytes.length),
    );
    return route.fulfill({
      json: {
        path: params.get('path'),
        offset,
        sizeBytes: bytes.length,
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
    return route.fulfill({ contentType: MIME, body: bytes });
  });
  await page.route('**/session/*/attachments', (route) =>
    route.fulfill({
      json: {
        attachments: [
          {
            type: 'resource',
            attachmentId: 'incoming.xlsx',
            mimeType: MIME,
            size: bytes.length,
          },
        ],
      },
    }),
  );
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

// 【補足】入力欄（CodeMirror エディタ）へ .xlsx を「貼り付け」たことを再現し、添付チップをクリックして
// プレビューを開く。Playwright のプロセス（Node.js）とブラウザは別プロセスなので、Buffer は base64 文字列で
// evaluate() に渡し、ブラウザ側で File / DataTransfer を組み立てて ClipboardEvent('paste') を発火させる。
async function pasteWorkbook(
  page: Page,
  bytes: Buffer,
  name = 'incoming.xlsx',
) {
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
    { base64: bytes.toString('base64'), name, mimeType: MIME },
  );
  await page
    .locator('[data-web-shell-composer-attachments]')
    .getByRole('button')
    .filter({ hasText: name })
    .first()
    .click();
}

// 【補足】メインのシナリオ。次を順に検証する:
//   1. 画面を開いた時点ではプレビューモジュールも Worker も読み込まれていない（遅延読み込み）
//   2. 成果物カードからプレビューを開くと、明示的な文字色・背景色が正しく描画される
//      （ダークテーマでも黒文字セルは白背景にして読めるようにする）
//   3. 数値書式・未計算数式・エラー値・結合セル（colspan=3）が正しく表示され、HTML 文字列は
//      要素として解釈されない（<img> が生成されない = XSS にならない）
//   4. 仮想スクロール: 末尾までスクロールすると先頭行（Revenue）が DOM から外れる
//   5. シートタブの切り替え（クリック / 矢印キー）、空シート、範囲制限表示、選択タブの色
//   6. Download で元のバイト列がそのまま保存される
//   7. ユーザー吹き出しの @ファイル参照から開いた場合も byte 読み取り API だけが使われる
test('previews artifact and @file with lazy Excel loading, formats and virtual scrolling', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1500, height: 1000 });
  const bytes = await workbookBytes();
  const scenario = createWebShellDaemonScenario({
    events: [
      referenceEvent(),
      toolCallEvent(
        'make-workbook',
        'Artifact',
        { file_path: workbookPath },
        { id: 2 },
      ),
      assistantTextEvent('The workbook is ready.', { id: 3 }),
      turnCompleteEvent('report', { id: 4 }),
    ],
    artifacts: [artifact()],
  });
  scenario.capabilities.features.push('session_artifacts');
  const modules: string[] = [];
  const workers: string[] = [];
  page.on('worker', (worker) => workers.push(worker.url()));
  page.on('request', (request) => {
    if (/SpreadsheetPreview|excel-preview\.worker/.test(request.url()))
      modules.push(request.url());
  });
  const mock = await install(page, info, scenario, bytes);
  await mock.open();
  expect(modules).toEqual([]);
  expect(workers).toEqual([]);
  await page
    .locator('[data-web-shell-message-list] [title="quarterly.xlsx"] > button')
    .click();
  const preview = page.locator(previewSelector);
  const table = preview.getByRole('table', { name: 'Quarterly', exact: true });
  await expect(table).toBeVisible();
  const explicitBlackCell = table.getByRole('cell', {
    name: 'Value',
    exact: true,
  });
  await expect(explicitBlackCell).toHaveCSS('color', 'rgb(0, 0, 0)');
  await expect(explicitBlackCell).toHaveCSS(
    'background-color',
    'rgb(255, 255, 255)',
  );
  const missingForegroundCell = table.getByRole('cell', {
    name: 'Notes',
    exact: true,
  });
  await expect(missingForegroundCell).toHaveCSS('font-weight', '700');
  await expect(missingForegroundCell).toHaveCSS('color', 'rgb(0, 0, 0)');
  await expect(missingForegroundCell).toHaveCSS(
    'background-color',
    'rgb(255, 255, 255)',
  );
  expect(modules.some((url) => url.includes('SpreadsheetPreview'))).toBe(true);
  // 【補足】Worker が 1 つだけ生成されたことを確認する。
  // Worker creation is observable in both dev and the production inline build.
  // Worker の生成は、開発サーバーでも本番のインライン化ビルドでも観測できる。
  expect(workers).toHaveLength(1);
  for (const value of [
    '¥1,234.50',
    '12.50%',
    '000123',
    '2026-10-08',
    '#DIV/0!',
    'Not calculated',
  ]) {
    await expect(table).toContainText(value);
  }
  await expect(
    table
      .getByRole('row')
      .filter({ hasText: 'Cached zero' })
      .getByRole('cell')
      .nth(1),
  ).toHaveText('0');
  await expect(
    table.getByRole('cell', { name: 'Merged report note', exact: true }),
  ).toHaveAttribute('colspan', '3');
  await expect(table).toContainText('<img src=x onerror=alert(1)>');
  await expect(table.locator('img')).toHaveCount(0);
  await preview.locator('[data-web-shell-excel-scroll]').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(table).toContainText('Row 105');
  await expect(table).not.toContainText('Revenue');
  await preview.getByRole('tab', { name: 'Details', exact: true }).click();
  await expect(
    preview.getByRole('table', { name: 'Details', exact: true }),
  ).toContainText('Second worksheet');
  await preview.getByRole('tab', { name: 'Empty', exact: true }).click();
  await expect(preview).toContainText('This worksheet is empty.');
  await expect(preview.getByRole('table')).toHaveCount(0);
  await preview.getByRole('tab', { name: 'Limited', exact: true }).click();
  await expect(preview).toContainText('Preview limited to');
  await expect(preview).toContainText('Visible limit marker');
  await expect(preview).not.toContainText('Outside preview limit');
  await preview.getByRole('tab', { name: 'Quarterly', exact: true }).click();
  await expect(table).toContainText('Revenue');
  await preview.getByRole('tab', { name: 'Quarterly', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(
    preview.getByRole('tab', { name: 'Details', exact: true }),
  ).toBeFocused();
  await expect(
    preview.getByRole('tab', { name: 'Details', exact: true }),
  ).toHaveAttribute('aria-selected', 'true');
  await expect(
    preview.getByRole('table', { name: 'Details', exact: true }),
  ).toContainText('Second worksheet');
  await page.keyboard.press('ArrowLeft');
  await expect(table).toContainText('Revenue');
  // 【補足】選択中タブの文字色が CSS 変数 --agent-blue-400 と一致するかを確かめる。CSS 変数の実際の値は
  // テーマで変わるため、同じ変数を指定したダミー span を差し込んで計算後の色を取得し、期待値として使う。
  const selectedColors = await preview
    .getByRole('tab', { name: 'Quarterly', exact: true })
    .evaluate((element) => {
      const sample = document.createElement('span');
      sample.style.color = 'var(--agent-blue-400)';
      element.append(sample);
      const colors = {
        actual: getComputedStyle(element).color,
        expected: getComputedStyle(sample).color,
      };
      sample.remove();
      return colors;
    });
  await expect(
    preview.getByRole('tab', { name: 'Quarterly', exact: true }),
  ).toHaveCSS('color', selectedColors.expected);
  await page.screenshot({
    path: info.outputPath('excel-artifact-mock-daemon.png'),
    animations: 'disabled',
  });
  const downloadPromise = page.waitForEvent('download');
  await preview.getByRole('link', { name: /Download/i }).click();
  const download = await downloadPromise;
  expect(await readFile((await download.path())!)).toEqual(bytes);
  const previousReads = mock.byteReads.length;
  await page
    .locator('[data-web-shell-user-bubble]')
    .getByText(workbookPath, { exact: true })
    .click();
  await expect(table).toBeVisible();
  await expect.poll(() => mock.byteReads.length).toBeGreaterThan(previousReads);
  expect(mock.byteReads.every((path) => path === workbookPath)).toBe(true);
  expect(mock.textReads).toEqual([]);
});

// 【補足】2000 行 × 50 列の大きなシートで、仮想スクロール（表示範囲付近の行だけ DOM に描画する方式）が
// 保たれることを検証する。主な確認点:
//   - 描画される行（tr[data-index]）は常に 70 行未満
//   - 改行を含むセル（B5）の行は高さが伸びる（100px 超）
//   - 描画ウィンドウをまたぐ結合セル（B40:C140）もスクロール後に colspan=2 で表示される
//   - 行番号列の幅は 56px が基本で、10 万行目の桁数やフォント拡大でも数字がはみ出さない
//   - 以前の行数上限（5000 行付近）を超えた Long シートの J5001 も表示できる
//   - シートを切り替えて戻るとスクロール位置が先頭に戻る
test('keeps large worksheets virtual while scrolling through wrapped and merged cells', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1500, height: 1000 });
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Large');
  for (let r = 1; r <= 2000; r++) {
    sheet.addRow(
      Array.from({ length: 50 }, (_, c) =>
        c === 0 ? `Record ${r}` : r * 50 + c,
      ),
    );
  }
  sheet.getCell('B5').value = 'Wrapped content\n'.repeat(8);
  sheet.mergeCells('B40:C140');
  sheet.getCell('B40').value = 'Cross-window merge';
  workbook.addWorksheet('Small').addRow(['Small sheet top']);
  const narrow = workbook.addWorksheet('Long');
  narrow.getCell('A1').value = 'Long sheet top';
  narrow.getCell('J5001').value = 'Past the former row limit';
  for (let i = 3; i < 22; i++)
    workbook.addWorksheet(`Extra ${i}`).addRow([`Sheet ${i} content`]);
  workbook.getWorksheet('Extra 21')!.getCell('A100000').value =
    'Last allowed row';
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
  const scenario = createWebShellDaemonScenario({
    events: [
      toolCallEvent(
        'make-workbook',
        'Artifact',
        { file_path: workbookPath },
        { id: 1 },
      ),
      turnCompleteEvent('report', { id: 2 }),
    ],
    artifacts: [artifact()],
  });
  scenario.capabilities.features.push('session_artifacts');
  const mock = await install(page, info, scenario, bytes);
  await mock.open();
  await page
    .locator('[data-web-shell-message-list] [title="quarterly.xlsx"] > button')
    .click();
  const preview = page.locator(previewSelector);
  const table = preview.getByRole('table', { name: 'Large', exact: true });
  const scroll = preview.locator('[data-web-shell-excel-scroll]');
  await expect(
    table.getByRole('cell', { name: 'Record 1', exact: true }),
  ).toBeVisible();
  await expect(
    preview.getByRole('button', {
      name: /Next worksheets|Previous worksheets/,
    }),
  ).toHaveCount(0);
  expect(await table.locator('tbody tr[data-index]').count()).toBeLessThan(70);
  expect(
    await table
      .locator('tbody tr[data-index="4"]')
      .evaluate((row) => row.getBoundingClientRect().height),
  ).toBeGreaterThan(100);
  await scroll.evaluate((element) => {
    element.scrollTop = 2500;
  });
  await expect(
    table.getByRole('cell', { name: 'Cross-window merge', exact: true }),
  ).toHaveAttribute('colspan', '2');
  await expect
    .poll(async () =>
      Number(
        await table
          .locator('tbody tr[data-index]')
          .first()
          .getAttribute('data-index'),
      ),
    )
    .toBeGreaterThan(39);
  for (const offset of ['end', 'start', 'end']) {
    await scroll.evaluate((element, target) => {
      element.scrollTop = target === 'end' ? element.scrollHeight : 0;
    }, offset);
    await expect(
      table.getByRole('cell', {
        name: offset === 'end' ? 'Record 2000' : 'Record 1',
        exact: true,
      }),
    ).toBeVisible();
    expect(await table.locator('tbody tr[data-index]').count()).toBeLessThan(
      70,
    );
  }
  await preview.getByRole('tab', { name: 'Small', exact: true }).click();
  await expect(preview.getByRole('table')).toContainText('Small sheet top');
  for (const selector of ['thead th:first-child', 'tbody th[scope="row"]']) {
    expect(
      await preview
        .getByRole('table')
        .locator(selector)
        .evaluate((element) => element.getBoundingClientRect().width),
    ).toBeCloseTo(56, 1);
  }
  await expect(preview.getByRole('tab')).toHaveCount(22);
  await preview.getByRole('tab', { name: 'Extra 21', exact: true }).click();
  await expect(preview.getByRole('table')).toContainText('Sheet 21 content');
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  const lastRowNumber = preview.getByRole('rowheader', {
    name: '100000',
    exact: true,
  });
  await expect(lastRowNumber).toBeVisible();
  await preview.getByRole('table').evaluate((element) => {
    element.style.fontSize = '20px';
    // 【補足】行番号セルの数字幅を意図的に広げ、セル内に収まるかを試す。
    // Stress digit width without changing the virtualizer's measured row height.
    // 仮想スクローラーが計測した行の高さは変えずに、数字の幅だけに負荷をかける。
    element.style.lineHeight = '20px';
  });
  expect(
    await lastRowNumber.evaluate(
      (element) => element.getBoundingClientRect().width,
    ),
  ).toBeGreaterThanOrEqual(56);
  const rowNumberBounds = await lastRowNumber.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    const cell = element.getBoundingClientRect();
    return { left: text.left - cell.left, right: cell.right - text.right };
  });
  expect(rowNumberBounds.left).toBeGreaterThanOrEqual(0);
  expect(rowNumberBounds.right).toBeGreaterThanOrEqual(0);
  await preview.screenshot({
    path: info.outputPath('adaptive-row-gutter.png'),
  });
  await preview.getByRole('tab', { name: 'Long', exact: true }).click();
  await expect(preview.getByRole('table')).toContainText('Long sheet top');
  await expect(preview).not.toContainText('Preview limited to');
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(
    preview
      .getByRole('table')
      .getByRole('cell', { name: 'Past the former row limit', exact: true }),
  ).toBeVisible();

  await preview.getByRole('tab', { name: 'Large', exact: true }).click();
  await expect(
    table.getByRole('cell', { name: 'Record 1', exact: true }),
  ).toBeVisible();
  expect(await scroll.evaluate((element) => element.scrollTop)).toBe(0);
});

// 【補足】60 枚のシートを持つブックで、シートタブが 50 枚ずつのグループに区切られることを検証する。
// 「Next worksheets」で次のグループ（10 枚）へ移動し、End / Home / ArrowLeft キーでグループをまたいで
// 最後・最初・前のシートへフォーカスと表示が移ることを確認する。
test('bounds worksheet tabs and reaches the final sheet across groups', async ({
  page,
}, info) => {
  const workbook = new ExcelJS.Workbook();
  for (let i = 0; i < 60; i++)
    workbook.addWorksheet(`Sheet ${i}`).addRow([`Content ${i}`]);
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
  const mock = await install(page, info, createWebShellDaemonScenario(), bytes);
  await mock.open();
  await pasteWorkbook(page, bytes);
  const preview = page.locator(previewSelector);
  await expect(preview.getByRole('table')).toContainText('Content 0');
  await expect(preview.getByRole('tab')).toHaveCount(50);
  await preview.getByRole('button', { name: 'Next worksheets' }).click();
  await expect(preview.getByRole('table')).toContainText('Content 50');
  await expect(preview.getByRole('tab')).toHaveCount(10);
  await preview
    .getByRole('tab', { name: 'Sheet 50', exact: true })
    .press('End');
  await expect(
    preview.getByRole('tab', { name: 'Sheet 59', exact: true }),
  ).toBeFocused();
  await expect(preview.getByRole('table')).toContainText('Content 59');
  await preview.screenshot({ path: info.outputPath('worksheet-groups.png') });
  await preview
    .getByRole('tab', { name: 'Sheet 59', exact: true })
    .press('Home');
  await expect(
    preview.getByRole('tab', { name: 'Sheet 0', exact: true }),
  ).toBeFocused();
  await expect(preview.getByRole('table')).toContainText('Content 0');
  await preview.getByRole('button', { name: 'Next worksheets' }).click();
  await preview
    .getByRole('tab', { name: 'Sheet 50', exact: true })
    .press('ArrowLeft');
  await expect(
    preview.getByRole('tab', { name: 'Sheet 49', exact: true }),
  ).toBeFocused();
  await expect(preview.getByRole('table')).toContainText('Content 49');
});

// 【補足】貼り付けた未送信の添付（ブラウザ内の Blob）は、daemon への読み取り要求なしにその場で
// プレビューされることを検証する。さらに ZIP として壊れた .xlsx を貼り付けると、エラー（role=alert）を
// 表示しつつ、元のバイト列はダウンロードできる（データを失わない）ことを確認する。
test('@smoke previews incoming unsent Blob and leaves invalid workbook downloadable', async ({
  page,
}, info) => {
  const bytes = await workbookBytes();
  const mock = await install(page, info, createWebShellDaemonScenario(), bytes);
  await mock.open();
  await pasteWorkbook(page, bytes);
  const preview = page.locator(previewSelector);
  await expect(preview.getByRole('table', { name: 'Quarterly' })).toContainText(
    'Revenue',
  );
  expect(mock.byteReads).toEqual([]);
  expect(mock.attachmentReads).toEqual([]);
  await pasteWorkbook(page, Buffer.from('not a ZIP workbook'), 'broken.xlsx');
  await expect(preview.getByRole('alert')).toBeVisible();
  await expect(preview.getByRole('table')).toHaveCount(0);
  const downloadPromise = page.waitForEvent('download');
  await preview.getByRole('link', { name: /Download/i }).click();
  const download = await downloadPromise;
  expect(await readFile((await download.path())!)).toEqual(
    Buffer.from('not a ZIP workbook'),
  );
});

// 【補足】送信済みでサーバーに保存された添付（resource）を、メッセージ内のファイルボタンと
// 「Sources」（ターンの参照元一覧）の両方から開けること、ページを開き直しても添付 API から
// 再取得してプレビューが復元されることを検証する。workspace のファイル API は使われないはず。
test('opens persisted attachment from message and Sources, then restores it after reload', async ({
  page,
}, info) => {
  const bytes = await workbookBytes();
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Read this workbook', { id: 1 }),
      {
        id: 2,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'user_message_chunk',
            content: {
              type: 'resource',
              attachmentId: 'incoming.xlsx',
              mimeType: MIME,
              size: bytes.length,
            },
          },
        },
      },
      assistantTextEvent('Workbook attached.', { id: 3 }),
      turnCompleteEvent('incoming', { id: 4 }),
    ],
  });
  scenario.capabilities.features.push('session_attachment_list');
  const mock = await install(page, info, scenario, bytes);
  await mock.open();
  await page
    .locator('[data-web-shell-user-files]')
    .getByRole('button', { name: /incoming.xlsx/ })
    .click();
  await expect(
    page.locator(previewSelector).getByRole('table', { name: 'Quarterly' }),
  ).toBeVisible();
  await page.locator('[data-web-shell-turn-sources-trigger]').click();
  await page
    .locator('[data-web-shell-turn-sources]')
    .getByRole('button', { name: 'incoming.xlsx', exact: true })
    .click();
  await expect(
    page.locator(previewSelector).getByRole('table', { name: 'Quarterly' }),
  ).toContainText('Revenue');
  const previousReads = mock.attachmentReads.length;
  await mock.open();
  await expect(
    page.locator(previewSelector).getByRole('table', { name: 'Quarterly' }),
  ).toContainText('Revenue');
  expect(mock.attachmentReads.length).toBeGreaterThan(previousReads);
  expect(mock.byteReads).toEqual([]);
  expect(mock.textReads).toEqual([]);
});

// 【補足】解析コストが過大になる悪意ある／異常なブックを拒否できるかの検証。jszip で sheet1.xml を直接書き換え、
//   - excessive merged area: A1:J10001 という巨大な結合範囲
//   - out-of-grid column definitions: Excel の列上限を大きく超える列定義（max=4294967295）
// を仕込む。プレビューは「too complex」のエラー表示となり、ダウンロードは元のまま可能で、
// リロード後に再度開いてもクラッシュしないことを確認する。
for (const kind of [
  'excessive merged area',
  'out-of-grid column definitions',
]) {
  test(`rejects ${kind} without losing the original download or crashing on reopen`, async ({
    page,
  }, info) => {
    const zip = await JSZip.loadAsync(await workbookBytes());
    const path = 'xl/worksheets/sheet1.xml';
    const xml = await zip.file(path)!.async('string');
    zip.file(
      path,
      kind === 'excessive merged area'
        ? xml.replace(
            /<mergeCells[^>]*>[\s\S]*?<\/mergeCells>/,
            '<mergeCells><mergeCell ref="A1:J10001"/></mergeCells>',
          )
        : xml.replace(
            '<sheetData>',
            '<cols><col min="1" max="4294967295" width="10"/></cols><sheetData>',
          ),
    );
    const bytes = await zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });
    const scenario = createWebShellDaemonScenario({
      events: [
        toolCallEvent(
          'make-workbook',
          'Artifact',
          { file_path: workbookPath },
          { id: 1 },
        ),
        turnCompleteEvent('report', { id: 2 }),
      ],
      artifacts: [artifact()],
    });
    scenario.capabilities.features.push('session_artifacts');
    const mock = await install(page, info, scenario, bytes);
    await mock.open();
    await page
      .locator(
        '[data-web-shell-message-list] [title="quarterly.xlsx"] > button',
      )
      .click();
    const preview = page.locator(previewSelector);
    await expect(preview.getByRole('alert')).toContainText('too complex');
    await expect(preview.getByRole('table')).toHaveCount(0);
    const downloadPromise = page.waitForEvent('download');
    await preview.getByRole('link', { name: /Download/i }).click();
    expect(await readFile((await (await downloadPromise).path())!)).toEqual(
      bytes,
    );
    await page.reload();
    await expect(preview.getByRole('alert')).toContainText('too complex');
    await page.screenshot({
      path: info.outputPath(
        kind === 'excessive merged area'
          ? 'excel-merge-limit-mock-daemon.png'
          : 'excel-column-limit-mock-daemon.png',
      ),
    });
  });
}

// 【補足】XFD1（Excel の最終列）や C5000 のような「書式だけ付いた空セル」が離れた位置にあっても、
// それに引きずられて表示範囲が膨らんだり範囲制限（status 表示）が出たりせず、実データ（2000 行 × 3 列 +
// 行番号列で columnheader 4 つ）だけが過不足なく表示されることを検証する。
test('retains all content when peripheral empty cells carry formatting', async ({
  page,
}, info) => {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Orders');
  for (let row = 1; row <= 2000; row++)
    sheet.addRow([`Order ${row}`, row, row * 2]);
  sheet.getCell('XFD1').font = { bold: true };
  sheet.getCell('C5000').font = { bold: true };
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  const scenario = createWebShellDaemonScenario({
    events: [
      toolCallEvent(
        'make-workbook',
        'Artifact',
        { file_path: workbookPath },
        { id: 1 },
      ),
      turnCompleteEvent('report', { id: 2 }),
    ],
    artifacts: [artifact()],
  });
  scenario.capabilities.features.push('session_artifacts');
  const mock = await install(page, info, scenario, bytes);
  await mock.open();
  await page
    .locator('[data-web-shell-message-list] [title="quarterly.xlsx"] > button')
    .click();
  const preview = page.locator(previewSelector);
  await expect(preview.getByRole('table')).toHaveAttribute(
    'aria-rowcount',
    '2001',
  );
  await expect(preview.getByRole('columnheader')).toHaveCount(4);
  await expect(preview.getByRole('status')).toHaveCount(0);
  await preview.locator('[data-web-shell-excel-scroll]').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(
    preview.getByRole('cell', { name: 'Order 2000', exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: info.outputPath('excel-formatted-extent-mock-daemon.png'),
  });
});

// 【補足】埋め込み先ホストの CSP（Content-Security-Policy）の worker-src 指定によって Web Worker が
// 禁止されている場合の挙動を検証する。セッションページのレスポンスヘッダーを書き換え、
//   - 許可（'self' blob:）: プレビューが表示される
//   - 禁止（'none'）: エラー表示となるがダウンロードは可能（フォールバック）
// をそれぞれ確認する。
for (const allowWorker of [false, true]) {
  test(`host worker policy ${allowWorker ? 'permits preview' : 'keeps download fallback'}`, async ({
    page,
  }, info) => {
    const bytes = await workbookBytes();
    const scenario = createWebShellDaemonScenario({
      events: [
        toolCallEvent(
          'make-workbook',
          'Artifact',
          { file_path: workbookPath },
          { id: 1 },
        ),
        turnCompleteEvent('report', { id: 2 }),
      ],
      artifacts: [artifact()],
    });
    scenario.capabilities.features.push('session_artifacts');
    const mock = await install(page, info, scenario, bytes);
    await page.route(
      (url) => url.pathname === `/session/${scenario.sessionId}`,
      async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          headers: {
            ...response.headers(),
            // 【補足】開発時と本番で Worker の読み込み元が違うため、許可時は 'self' と blob: の両方を指定する。
            // Vite dev serves a worker URL; production inlines the worker as a blob.
            // Vite の開発サーバーは Worker を URL で配信し、本番ビルドは Worker を blob としてインライン化する。
            'content-security-policy': allowWorker
              ? "worker-src 'self' blob:"
              : "worker-src 'none'",
          },
        });
      },
    );
    await mock.open();
    await page
      .locator(
        '[data-web-shell-message-list] [title="quarterly.xlsx"] > button',
      )
      .click();
    const preview = page.locator(previewSelector);
    if (allowWorker) {
      await expect(preview.getByRole('table')).toBeVisible();
      await expect(preview.getByRole('alert')).toHaveCount(0);
    } else {
      await expect(preview.getByRole('alert')).toBeVisible();
      await expect(preview.getByRole('table')).toHaveCount(0);
    }
    const downloadPromise = page.waitForEvent('download');
    await preview.getByRole('link', { name: /Download/i }).click();
    const download = await downloadPromise;
    expect(await readFile((await download.path())!)).toEqual(bytes);
  });
}

// 【補足】遅延読み込みするプレビューモジュール（SpreadsheetPreview の JS チャンク）の取得がネットワーク
// エラーで失敗しても、成果物と貼り付け添付の両方がダウンロード可能なまま残ることを検証する。
// モジュール読み込み失敗時はファイル本体の読み取り（byteReads）も行われないことを確認する。
test('keeps artifact and incoming Blob downloadable when the lazy preview module fails', async ({
  page,
}, info) => {
  const bytes = await workbookBytes();
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Prepare the workbook', { id: 1 }),
      toolCallEvent(
        'make-workbook',
        'Artifact',
        { file_path: workbookPath },
        { id: 2 },
      ),
      assistantTextEvent('The workbook is ready.', { id: 3 }),
      turnCompleteEvent('report', { id: 4 }),
    ],
    artifacts: [artifact()],
  });
  scenario.capabilities.features.push('session_artifacts');
  const mock = await install(page, info, scenario, bytes);
  const blockedModules: string[] = [];
  await page.route(
    /\/SpreadsheetPreview(?:-[^/?]+)?\.(?:tsx|js)(?:\?|$)/,
    (route) => {
      blockedModules.push(route.request().url());
      return route.abort('failed');
    },
  );
  await mock.open();
  await page
    .locator('[data-web-shell-message-list] [title="quarterly.xlsx"] > button')
    .click();
  const panel = page.getByRole('complementary', {
    name: 'Right panel',
    exact: true,
  });
  await expect(panel.getByRole('alert')).toBeVisible();
  expect(blockedModules.length).toBeGreaterThan(0);
  await expect(panel.locator(previewSelector)).toHaveCount(0);
  expect(mock.byteReads).toEqual([]);
  const artifactDownloadPromise = page.waitForEvent('download');
  await panel.getByRole('button', { name: 'Download', exact: true }).click();
  const artifactDownload = await artifactDownloadPromise;
  expect(await readFile((await artifactDownload.path())!)).toEqual(bytes);
  const workspaceReadCount = mock.byteReads.length;
  await pasteWorkbook(page, bytes);
  await expect(panel.getByRole('alert')).toBeVisible();
  const attachmentDownloadPromise = page.waitForEvent('download');
  await panel
    .getByRole('link', { name: 'Download incoming.xlsx', exact: true })
    .click();
  const attachmentDownload = await attachmentDownloadPromise;
  expect(await readFile((await attachmentDownload.path())!)).toEqual(bytes);
  expect(mock.byteReads).toHaveLength(workspaceReadCount);
  expect(mock.attachmentReads).toEqual([]);
  expect(mock.textReads).toEqual([]);
});
