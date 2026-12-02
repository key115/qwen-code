// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import SpreadsheetPreview from './SpreadsheetPreview';
import type {
  ExcelPreviewResult,
  ExcelPreviewSheet,
} from './excel-preview-types';

// 【補足】このファイルの役割: SpreadsheetPreview.tsx（Excel ブックを Web Worker で解析し、シートタブと
// 仮想化した表で右パネルに表示するコンポーネント）の単体テスト。呼び出し元は ArtifactPanel.tsx。
// Worker は偽クラスに差し替え、テスト側から onmessage / onerror を直接呼んで Worker の応答を再現する。
// 検証の柱: 大量シート時のタブの表示数制限とキーボード操作、Worker 失敗時もダウンロードできること、
// 10 MiB の上限（ちょうど 10 MiB は許可）、古い Worker・古い応答の破棄、選択シートだけの要求と行の仮想化、
// 読み込み/シートそれぞれの 30 秒タイムアウト、セル内容の HTML を実行しないこと。

// 【補足】Worker のモック。vite の `?worker&inline` インポートを偽クラスに置き換え、生成のたびに
// constructWorker() を呼んで workers 配列に自分を登録する（テストは workers[n] を通じて応答を送る）。
// constructWorker に例外を投げさせれば「Worker の生成がブロックされた」状況も再現できる。

const { workers, constructWorker } = vi.hoisted(() => ({
  constructWorker: vi.fn(),
  workers: [] as Array<{
    onmessage?: (event: { data: ExcelPreviewResult }) => void;
    onerror?: () => void;
    terminate: ReturnType<typeof vi.fn>;
    postMessage: ReturnType<typeof vi.fn>;
  }>,
}));
vi.mock('./excel-preview.worker?worker&inline', () => ({
  default: class {
    terminate = vi.fn();
    postMessage = vi.fn();
    constructor() {
      constructWorker();
      workers.push(this);
    }
  },
}));

let root: Root;
let container: HTMLDivElement;
// 【補足】テスト用の小さな Blob（Node.js の Blob を DOM の Blob 型として扱う）と、
// revokeObjectURL のモック（Blob URL の解放を検証する）。
const blob = () => new NodeBlob(['xlsx bytes']) as unknown as Blob;
const revoke = vi.fn();
// 【補足】data（添付 Blob）を渡してプレビューを描画する。path はダウンロード名にもなる。
async function render(data: Blob, path = 'report.xlsx') {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <SpreadsheetPreview data={data} workspacePath={path} />
      </I18nProvider>,
    );
  });
}

describe('SpreadsheetPreview', () => {
  // 【補足】jsdom はレイアウト計算をしないため、仮想スクロール（@tanstack/react-virtual）が使う
  // 要素サイズを偽装する（行 TR は高さ 29px、それ以外は高さ 600px・幅 800px）。
  // createObjectURL はその時点の Worker 数を含む 'blob:excel-N' を返すようにして、どの URL が解放されたか判別する。
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
      function (this: HTMLElement) {
        return this.tagName === 'TR' ? 29 : 600;
      },
    );
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    workers.length = 0;
    constructWorker.mockReset();
    revoke.mockClear();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => `blob:excel-${workers.length}`),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revoke,
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  // 【補足】5,000 シートのブックでも DOM に出すタブは 50 個に制限しつつ、すべてのシートへ到達できることを確認する:
  // - 「次のシート群」ボタンで 50 番、「前」で 49 番を要求し、アクティブなタブを scrollIntoView で表示する
  // - 矢印キーで隣のシート、End で最後（4999）、Home で先頭（0）へ移動し、フォーカスも移る
  // - 先頭のページでは「前」ボタンが無効で、押しても要求は増えない
  it('bounds mounted tabs while every worksheet remains keyboard reachable', async () => {
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    await render(blob());
    const worker = workers[0]!;
    act(() =>
      worker.onmessage?.({
        data: {
          type: 'loaded',
          workbook: {
            sheetNames: Array.from({ length: 5000 }, (_, i) => `Sheet ${i}`),
          },
        },
      }),
    );
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(50);
    const next = container.querySelector<HTMLButtonElement>(
      '[aria-label="Next worksheets"]',
    )!;
    const tabList = container.querySelector<HTMLElement>('[role="tablist"]')!;
    tabList.scrollLeft = 3200;
    act(() => next.click());
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      type: 'sheet',
      index: 50,
    });
    const active = container.querySelector('[role="tab"][data-state="active"]');
    expect(scrollIntoView.mock.contexts).toContain(active);
    const previous = container.querySelector<HTMLButtonElement>(
      '[aria-label="Previous worksheets"]',
    )!;
    act(() => previous.click());
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      type: 'sheet',
      index: 49,
    });
    act(() => next.click());
    const key = (value: string) =>
      act(() => {
        container
          .querySelector('[role="tab"][data-state="active"]')!
          .dispatchEvent(
            new KeyboardEvent('keydown', {
              key: value,
              bubbles: true,
              cancelable: true,
            }),
          );
      });
    key('ArrowLeft');
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      type: 'sheet',
      index: 49,
    });
    expect(document.activeElement?.textContent).toBe('Sheet 49');
    key('End');
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(50);
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      type: 'sheet',
      index: 4999,
    });
    expect(document.activeElement?.textContent).toBe('Sheet 4999');
    key('Home');
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      type: 'sheet',
      index: 0,
    });
    expect(document.activeElement?.textContent).toBe('Sheet 0');
    expect(previous.disabled).toBe(true);
    const requests = worker.postMessage.mock.calls.length;
    act(() => previous.click());
    expect(worker.postMessage).toHaveBeenCalledTimes(requests);
  });

  // 【補足】ワークスペースのファイルを読み込み中にダウンロードボタンを押して 2 つ目の読み込みを並行させ、
  // プレビューの読み込みは成功・ダウンロード側は失敗させる。プレビューは使えたまま（表とシート切替が動く）、
  // ダウンロード失敗はアラートではなく status で控えめに示し、ダウンロードリンクを押すとその表示が消える。
  it('keeps a loaded preview usable when an overlapping download fails', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    type Bytes = {
      path: string;
      offset: number;
      sizeBytes: number;
      returnedBytes: number;
      contentBase64: string;
    };
    const pending: Array<{
      resolve: (bytes: Bytes) => void;
      reject: (reason: Error) => void;
    }> = [];
    const actions = {
      stat: vi
        .fn()
        .mockResolvedValue({ type: 'file', sizeBytes: 4, modifiedMs: 1 }),
      readFileBytes: vi.fn(
        () =>
          new Promise<Bytes>((resolve, reject) =>
            pending.push({ resolve, reject }),
          ),
      ),
      readWorkspaceFile: vi.fn(),
      listScheduledTasks: vi.fn(),
      updateScheduledTask: vi.fn(),
      deleteScheduledTask: vi.fn(),
    };
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <SpreadsheetPreview
            workspacePath="report.xlsx"
            workspaceActions={actions}
          />
        </I18nProvider>,
      ),
    );
    expect(pending).toHaveLength(1);
    await act(async () => container.querySelector('button')!.click());
    expect(pending).toHaveLength(2);
    await act(async () => {
      pending[0]!.resolve({
        path: 'report.xlsx',
        offset: 0,
        sizeBytes: 4,
        returnedBytes: 4,
        contentBase64: 'eGxzeA==',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const worker = workers[0]!;
    act(() =>
      worker.onmessage?.({
        data: { type: 'loaded', workbook: { sheetNames: ['One', 'Two'] } },
      }),
    );
    act(() =>
      worker.onmessage?.({
        data: {
          type: 'sheet',
          index: 0,
          sheet: {
            name: 'One',
            columns: 1,
            truncated: false,
            merges: [],
            rows: [[{ text: 'Revenue', style: {} }]],
          },
        },
      }),
    );
    await act(async () => pending[1]!.reject(new Error('Download failed')));
    expect(container.querySelector('table')?.textContent).toContain('Revenue');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      'Download failed',
    );
    const download = container.querySelector<HTMLAnchorElement>('a[download]')!;
    download.addEventListener('click', (event) => event.preventDefault());
    await act(async () => download.click());
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('table')?.textContent).toContain('Revenue');
    act(() =>
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]!.focus(),
    );
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      type: 'sheet',
      index: 1,
    });
  });

  // 【補足】Worker の生成自体が失敗した場合（CSP などのポリシーで SecurityError）と、生成後に非同期エラーが
  // 起きた場合の両方で、エラーを表示しつつ元ファイルのダウンロードリンク（Blob URL）は残すことを確認する。
  // 非同期エラーでは Worker を terminate する。Blob URL は表示中は解放せず、アンマウントで解放する。
  it.each(['construction', 'async error'])(
    'keeps the original downloadable when worker %s fails',
    async (failure) => {
      if (failure === 'construction') {
        constructWorker.mockImplementationOnce(() => {
          throw new DOMException('Worker blocked by policy', 'SecurityError');
        });
      }
      const original = blob();
      await render(original);
      if (failure === 'async error') {
        act(() => workers[0]!.onerror?.());
        expect(workers[0]!.terminate).toHaveBeenCalled();
      } else {
        expect(workers).toHaveLength(0);
      }
      expect(container.querySelector('[role="alert"]')?.textContent).toMatch(
        failure === 'construction' ? /blocked by policy/ : /Unable to preview/,
      );
      const download = container.querySelector('a');
      expect(download?.href).toBe('blob:excel-0');
      expect(download?.download).toBe('report.xlsx');
      expect(URL.createObjectURL).toHaveBeenCalledWith(original);
      expect(revoke).not.toHaveBeenCalled();
      act(() => root.render(null));
      expect(revoke).toHaveBeenCalledWith('blob:excel-0');
    },
  );

  // 【補足】上限ちょうど（10 MiB）のファイルは、添付でもワークスペースからでも解析を許可する（境界値テスト）。
  // ワークスペースの場合は readFileBytes でチャンク読み込みされ（readWorkspaceFile のテキスト読み込みは使わない）、
  // Worker に渡す 'load' メッセージのバイト数が 10 MiB と一致することを確認する。
  it.each(['attachment', 'workspace'])(
    'accepts an exactly 10 MiB %s for parsing',
    async (source) => {
      const size = 10 * 1024 * 1024;
      if (source === 'attachment') {
        await render(new NodeBlob([new Uint8Array(size)]) as unknown as Blob);
      } else {
        vi.stubGlobal('Blob', NodeBlob);
        const actions = {
          stat: vi.fn().mockResolvedValue({
            type: 'file',
            sizeBytes: size,
            modifiedMs: 1,
          }),
          readFileBytes: vi.fn(
            async (
              path: string,
              options: { offset?: number; maxBytes?: number } = {},
            ) => {
              const offset = options.offset ?? 0;
              const length = Math.min(options.maxBytes ?? size, size - offset);
              return {
                path,
                offset,
                sizeBytes: size,
                returnedBytes: length,
                contentBase64: Buffer.alloc(length).toString('base64'),
              };
            },
          ),
          readWorkspaceFile: vi.fn(),
          listScheduledTasks: vi.fn(),
          updateScheduledTask: vi.fn(),
          deleteScheduledTask: vi.fn(),
        };
        await act(async () =>
          root.render(
            <I18nProvider language="en">
              <SpreadsheetPreview
                workspacePath="report.xlsx"
                workspaceActions={actions}
              />
            </I18nProvider>,
          ),
        );
        await act(async () => {
          await vi.waitFor(() => expect(workers).toHaveLength(1));
        });
        expect(actions.readFileBytes).toHaveBeenCalled();
        expect(actions.readWorkspaceFile).not.toHaveBeenCalled();
      }
      expect(workers).toHaveLength(1);
      const request = workers[0]!.postMessage.mock.calls[0]![0];
      expect(request.type).toBe('load');
      expect(request.data.byteLength).toBe(size);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.querySelector('a')?.download).toBe('report.xlsx');
    },
  );

  // 【補足】別のファイルに切り替えると、古い Worker を terminate して古い Blob URL を解放し、古い Worker からの
  // 遅れたエラーは無視する。新しいシートのセルにある '<script>' はテキストとして表示され、
  // script 要素にはならない（XSS 防止）。アンマウントで現在の Worker も終了し、URL も解放される。
  it('terminates replaced work and ignores stale results, retaining the original download', async () => {
    await render(blob());
    const first = workers[0]!;
    expect(first.postMessage).toHaveBeenCalledOnce();
    await render(blob(), 'second.xlsx');
    expect(first.terminate).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith('blob:excel-0');
    act(() => first.onmessage?.({ data: { type: 'error' } }));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    act(() =>
      workers[1]!.onmessage?.({
        data: {
          type: 'loaded',
          workbook: { sheetNames: ['Current'] },
        },
      }),
    );
    act(() =>
      workers[1]!.onmessage?.({
        data: {
          type: 'sheet',
          index: 0,
          sheet: {
            name: 'Current',
            columns: 1,
            truncated: false,
            merges: [],
            rows: [[{ text: '<script>safe</script>', style: {} }]],
          },
        },
      }),
    );
    expect(container.querySelector('table')?.textContent).toContain(
      '<script>safe</script>',
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('a')?.download).toBe('second.xlsx');
    expect(workers[1]!.terminate).not.toHaveBeenCalled();
    act(() => root.unmount());
    expect(workers[1]!.terminate).toHaveBeenCalled();
    expect(revoke).toHaveBeenCalledWith('blob:excel-1');
    root = createRoot(container);
  });

  // 【補足】ブック読み込み後は選択中のシート（0 番）だけを Worker に要求すること、2,000 行のシートでも
  // 見えている行だけ（50 行未満）を DOM に出す（行の仮想化。aria-rowcount はヘッダー込みの 2001）こと、
  // シートを切り替えた後に届いた前のシートの応答は捨てることを確認する。
  // また未計算の数式セルには「Not calculated」の注記が出て、薄い文字色（muted）にはしない。
  it('requests only the selected sheet, ignores stale results and mounts only visible rows', async () => {
    await render(blob());
    const worker = workers[0]!;
    expect(worker.postMessage.mock.calls[0]![0].type).toBe('load');
    act(() =>
      worker.onmessage?.({
        data: {
          type: 'loaded',
          workbook: { sheetNames: ['Large', 'Small'] },
        },
      }),
    );
    expect(worker.postMessage.mock.calls.slice(1)).toEqual([
      [{ type: 'sheet', index: 0 }],
    ]);
    const sheet: ExcelPreviewSheet = {
      name: 'Large',
      columns: 1,
      merges: [],
      truncated: false,
      rows: Array.from({ length: 2000 }, (_, i) => [
        { text: `Row ${i + 1}`, style: {} },
      ]),
    };
    act(() => worker.onmessage?.({ data: { type: 'sheet', index: 0, sheet } }));
    expect(
      container.querySelectorAll('tbody tr[data-index]').length,
    ).toBeGreaterThan(0);
    expect(
      container.querySelectorAll('tbody tr[data-index]').length,
    ).toBeLessThan(50);
    expect(
      container.querySelector('table')?.getAttribute('aria-rowcount'),
    ).toBe('2001');
    expect(container.querySelector('table')?.textContent).toContain('Row 1');
    expect(container.querySelector('table')?.textContent).not.toContain(
      'Row 2000',
    );
    const second =
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]!;
    act(() => second.focus());
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      type: 'sheet',
      index: 1,
    });
    expect(container.querySelector('table')).toBeNull();
    act(() => worker.onmessage?.({ data: { type: 'sheet', index: 0, sheet } }));
    expect(container.querySelector('table')).toBeNull();
    act(() =>
      worker.onmessage?.({
        data: {
          type: 'sheet',
          index: 1,
          sheet: {
            ...sheet,
            name: 'Small',
            rows: [
              [{ text: 'Selected sheet', style: {} }],
              [{ text: '', formula: '1+1', uncalculated: true, style: {} }],
            ],
          },
        },
      }),
    );
    expect(container.querySelector('table')?.textContent).toContain(
      'Selected sheet',
    );
    const annotation = container.querySelector('td span')!;
    expect(annotation.textContent).toContain('Not calculated');
    expect(annotation.classList.contains('text-muted-foreground')).toBe(false);
    expect(worker.terminate).not.toHaveBeenCalled();
  });

  // 【補足】偽タイマーでブックの読み込みを 30 秒待たせると「took too long」のエラーになり Worker を終了する。
  // 元ファイルのダウンロードは残り、その後に届いた Worker のメッセージは無視される。
  it('shows a timeout with a downloadable original and ignores late worker messages', async () => {
    vi.useFakeTimers();
    await render(blob(), 'slow.xlsx');
    act(() => vi.advanceTimersByTime(30000));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'took too long',
    );
    expect(container.querySelector('a')?.download).toBe('slow.xlsx');
    const last = workers.at(-1)!;
    expect(last.terminate).toHaveBeenCalled();
    act(() =>
      last.onmessage?.({
        data: {
          type: 'loaded',
          workbook: { sheetNames: [] },
        },
      }),
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'took too long',
    );
  });

  // 【補足】シートの読み込みにはブック読み込みとは別の 30 秒タイムアウトがあることを確認する。
  // 29 秒でブック読み込みが完了 → シート要求開始。31 秒時点ではまだエラーにならず、
  // 59 秒（シート要求から 30 秒）でタイムアウトして Worker を終了する。その後はタブや前後ボタンが無効で
  // 押しても要求せず、遅れて届いたシートは表示しない。ダウンロードは残る。
  it('gives the selected sheet its own timeout and ignores a result after it expires', async () => {
    vi.useFakeTimers();
    await render(blob(), 'slow-sheet.xlsx');
    const worker = workers.at(-1)!;
    act(() => vi.advanceTimersByTime(29000));
    act(() =>
      worker.onmessage?.({
        data: {
          type: 'loaded',
          workbook: {
            sheetNames: Array.from({ length: 60 }, (_, i) => `Slow ${i}`),
          },
        },
      }),
    );
    act(() => vi.advanceTimersByTime(2000));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(worker.terminate).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(28000));
    expect(worker.terminate).toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'took too long',
    );
    const requests = worker.postMessage.mock.calls.length;
    for (const button of container.querySelectorAll<HTMLButtonElement>(
      '[role="tab"], [aria-label="Next worksheets"], [aria-label="Previous worksheets"]',
    )) {
      expect(button.disabled).toBe(true);
      act(() => button.click());
    }
    expect(worker.postMessage).toHaveBeenCalledTimes(requests);
    expect(container.querySelector('a')?.download).toBe('slow-sheet.xlsx');
    act(() =>
      worker.onmessage?.({
        data: {
          type: 'sheet',
          index: 0,
          sheet: {
            name: 'Slow',
            columns: 1,
            rows: [[{ text: 'Late', style: {} }]],
            merges: [],
            truncated: false,
          },
        },
      }),
    );
    expect(container.querySelector('table')).toBeNull();
  });

  // 【補足】ワークスペースのファイルが 10 MiB を超えると stat の段階で判明し、本体を読まず Worker も作らずに
  // エラーを出す。ワークスペースから直接ダウンロードするボタン（有効状態）は提供する。
  it('does not read oversized workspace files and offers a separate download', async () => {
    const actions = {
      stat: vi.fn().mockResolvedValue({
        type: 'file',
        sizeBytes: 11 * 1024 * 1024,
        modifiedMs: 1,
      }),
      readFileBytes: vi.fn(),
      readWorkspaceFile: vi.fn(),
      listScheduledTasks: vi.fn(),
      updateScheduledTask: vi.fn(),
      deleteScheduledTask: vi.fn(),
    };
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <SpreadsheetPreview
            workspacePath="large.xlsx"
            workspaceActions={actions}
          />
        </I18nProvider>,
      ),
    );
    expect(actions.stat).toHaveBeenCalledWith('large.xlsx');
    expect(actions.readFileBytes).not.toHaveBeenCalled();
    expect(workers).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '10 MiB',
    );
    expect(
      [...container.querySelectorAll('button')].some(
        (button) =>
          button.textContent?.includes('Download') && !button.disabled,
      ),
    ).toBe(true);
  });

  // 【補足】10 MiB を 1 バイトでも超える添付は Worker（パーサー）を起動する前に拒否し、ダウンロードリンクは残す。
  it('rejects oversized attachments before starting a parser and keeps download available', async () => {
    await render(
      new NodeBlob([new Uint8Array(10 * 1024 * 1024 + 1)]) as unknown as Blob,
    );
    expect(workers).toHaveLength(0);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '10 MiB',
    );
    expect(container.querySelector('a')?.download).toBe('report.xlsx');
  });
});
