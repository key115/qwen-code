// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Blob as NodeBlob } from 'node:buffer';
import { I18nProvider } from '../../i18n';
import DocxPreview from './DocxPreview';

// 【補足】このファイルの役割: DocxPreview.tsx（Word 文書 .docx を docx-preview で HTML 化し、
// サンドボックス化した iframe に描画するコンポーネント）の単体テスト。呼び出し元は ArtifactPanel.tsx。
// docx-preview の renderAsync はモックし、iframe の body に任意の HTML を流し込む形で再現する。
// 検証の柱: iframe のサンドボックス/CSP 設定とリンク無害化（セキュリティ）、ワークスペース読み込みと
// 再読込の条件、10 MiB 上限、再試行、古い描画の破棄、30 秒タイムアウト、Blob URL の解放、アンマウント後の無視。

// 【補足】docx-preview の renderAsync をモック関数に差し替える（vi.hoisted で vi.mock より先に作る）。

const { renderAsync } = vi.hoisted(() => ({ renderAsync: vi.fn() }));
vi.mock('docx-preview', () => ({ renderAsync }));

let root: Root;
let container: HTMLDivElement;
const bytes = Buffer.from('DOCX bytes');
// 【補足】ワークスペース API のモック（DocxPreview が使うのは stat と readFileBytes だけ）。
const actions = {
  stat: vi.fn(),
  readFileBytes: vi.fn(),
};
const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
// 【補足】↑ jsdom の URL.createObjectURL / revokeObjectURL の元の定義（無ければ undefined）を保存し、
// afterEach で元に戻すために使う（テストで差し替えた関数を他のテストファイルへ漏らさない）。

// 【補足】DocxPreview を描画し、iframe に load イベントを送って「iframe 文書の準備完了」を再現する
// （実装は onLoad で contentDocument を state に入れてから描画 effect を走らせる）。iframe 要素を返す。
function render(props: Partial<Parameters<typeof DocxPreview>[0]> = {}) {
  act(() =>
    root.render(
      <I18nProvider language="en">
        <DocxPreview
          workspacePath="report.docx"
          workspaceActions={actions}
          {...props}
        />
      </I18nProvider>,
    ),
  );
  const frame = container.querySelector('iframe')!;
  act(() => frame.dispatchEvent(new Event('load')));
  return frame;
}

// 【補足】マクロタスクを 1 回進めて、非同期の読み込み・描画（Promise チェーン）を act 内で完了させる。
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// 【補足】毎テストの準備:
// - Blob を Node.js 版に差し替える（jsdom の Blob は arrayBuffer() を持たないことがあるため【推測】）。
// - createObjectURL は固定の 'blob:docx-download' を返すモックにする。
// - stat / readFileBytes は 'DOCX bytes' の 10 バイトファイルを 1 回で返す。
// - renderAsync は body に本文と危険なリンク（javascript: URL・target="_top"）を書き込む。
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('Blob', NodeBlob);
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn(() => 'blob:docx-download'),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  });
  actions.stat.mockResolvedValue({
    type: 'file',
    sizeBytes: bytes.length,
    modifiedMs: 1,
  });
  actions.readFileBytes.mockResolvedValue({
    contentBase64: bytes.toString('base64'),
    offset: 0,
    returnedBytes: bytes.length,
    sizeBytes: bytes.length,
  });
  renderAsync.mockImplementation(
    async (_bytes: ArrayBuffer, body: HTMLElement) => {
      body.innerHTML =
        '<p>Preview content</p><a href="javascript:alert(1)" target="_top">Document link</a>';
    },
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  container.remove();
  vi.unstubAllGlobals();
  for (const [name, descriptor] of [
    ['createObjectURL', originalCreate],
    ['revokeObjectURL', originalRevoke],
  ] as const) {
    if (descriptor) Object.defineProperty(URL, name, descriptor);
    else Reflect.deleteProperty(URL, name);
  }
});

describe('DocxPreview', () => {
  // 【補足】data（Blob）が渡された場合はワークスペースを読まずにそのバイト列を描画すること、および
  // セキュリティ設定を確認する:
  // - renderAsync のオプション（画像を base64 URL 化、altChunk（埋め込み HTML 等）を描画しない）
  // - iframe は sandbox="allow-same-origin"（スクリプト不可）、referrerpolicy="no-referrer"
  // - srcdoc の CSP が default-src 'none' で、画像・フォントは data: のみ許可
  // - 文書内リンクの href / target が除去され（javascript: リンクを無効化）、内容は iframe の中にだけ描画される
  // - ダウンロードリンクは Blob URL を指す
  it('renders supplied bytes without workspace reads and disables document navigation', async () => {
    const frame = render({
      data: new Blob([bytes]),
      workspaceActions: undefined,
    });
    await settle();
    expect(actions.stat).not.toHaveBeenCalled();
    expect(actions.readFileBytes).not.toHaveBeenCalled();
    expect(Buffer.from(renderAsync.mock.calls[0]![0])).toEqual(bytes);
    expect(renderAsync.mock.calls[0]![3]).toEqual({
      useBase64URL: true,
      renderAltChunks: false,
    });
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.srcdoc).toContain("default-src 'none'");
    expect(frame.srcdoc).toContain('img-src data:; font-src data:;');
    expect(frame.style.visibility).toBe('visible');
    expect(frame.contentDocument!.body.textContent).toContain(
      'Preview content',
    );
    expect(
      frame.contentDocument!.querySelector('a')?.hasAttribute('href'),
    ).toBe(false);
    expect(
      frame.contentDocument!.querySelector('a')?.hasAttribute('target'),
    ).toBe(false);
    expect(container.querySelector('p')).toBeNull();
    expect(container.querySelector('a[download]')?.getAttribute('href')).toBe(
      'blob:docx-download',
    );
  });

  // 【補足】1. `#` や `?` を含むパスを URL として解釈せず、そのままの文字列で readFileBytes に渡すこと
  //    （チャンクサイズ 256 KiB）。stat は読み込み前後の 2 回（途中変更の検出のため）。
  // 2. artifactVersion が変わると再読込し、古い Blob URL を解放する（revoke 1 回）。
  // 3. workspaceActions が別オブジェクトに変わっても、新しい actions で再読込する。元の actions は
  //    バージョン 1・2 の 2 回分（stat 計 4 回・readFileBytes 計 2 回）のまま増えない。
  // 4. アンマウントで残りの Blob URL も解放される（合計 3 回）。
  it('reads literal workspace paths as bytes and reloads for versions and workspace actions', async () => {
    const props = {
      workspacePath: 'reports.xlsx#approved/Q3?final.DOCX',
      artifactVersion: '1',
    };
    render(props);
    await settle();
    expect(actions.readFileBytes).toHaveBeenCalledWith(props.workspacePath, {
      offset: 0,
      maxBytes: 256 * 1024,
    });
    expect(actions.stat).toHaveBeenCalledTimes(2);
    render({ ...props, artifactVersion: '2' });
    await settle();
    expect(actions.readFileBytes).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    const secondary = {
      stat: vi.fn().mockResolvedValue({
        type: 'file',
        sizeBytes: bytes.length,
        modifiedMs: 1,
      }),
      readFileBytes: vi.fn().mockResolvedValue({
        contentBase64: bytes.toString('base64'),
        offset: 0,
        returnedBytes: bytes.length,
        sizeBytes: bytes.length,
      }),
    };
    render({ ...props, workspaceActions: secondary });
    await settle();
    expect(secondary.readFileBytes).toHaveBeenCalledTimes(1);
    expect(secondary.stat).toHaveBeenCalledTimes(2);
    expect(actions.readFileBytes).toHaveBeenCalledTimes(2);
    expect(actions.stat).toHaveBeenCalledTimes(4);
    act(() => root.render(null));
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(3);
  });

  // 【補足】読み込みエラー（Read denied）→「Try again」で再試行 → 今度は DOCX の解析失敗（Invalid ZIP）で
  // 「Unable to preview this DOCX」と表示されるが、ファイル自体は読めているのでダウンロードリンクは残ること、
  // さらに再試行すると正常に描画され iframe が表示されることを確認する。
  it('retries read errors and retains downloads after parse errors', async () => {
    actions.readFileBytes.mockRejectedValueOnce(new Error('Read denied'));
    render();
    await settle();
    expect(container.textContent).toContain('Read denied');
    const retry = () =>
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Try again',
      )!;
    renderAsync.mockRejectedValueOnce(new Error('Invalid ZIP'));
    act(() => retry().click());
    await settle();
    expect(container.textContent).toContain('Unable to preview this DOCX');
    expect(container.querySelector('a[download]')).not.toBeNull();
    act(() => retry().click());
    await settle();
    expect(container.querySelector('iframe')!.style.visibility).toBe('visible');
  });

  // 【補足】stat で 10 MiB 超と分かったら、本体を読む前に「up to 10 MiB」のエラーを出し、
  // readFileBytes も renderAsync も呼ばないこと。ワークスペースからの「Download」ボタンは残ることを確認する。
  it('rejects oversized workspace files before reads but permits downloading the original', async () => {
    actions.stat.mockResolvedValue({
      type: 'file',
      sizeBytes: 10 * 1024 * 1024 + 1,
      modifiedMs: 1,
    });
    render();
    await settle();
    expect(container.textContent).toContain('up to 10 MiB');
    expect(actions.readFileBytes).not.toHaveBeenCalled();
    expect(renderAsync).not.toHaveBeenCalled();
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent === 'Download',
      ),
    ).toBe(true);
  });

  // 【補足】渡された Blob が 10 MiB 超の場合も解析せずエラー表示し、Blob URL のダウンロードリンクは提供する。
  it('keeps an oversized supplied Blob downloadable without parsing or workspace reads', async () => {
    render({ data: new Blob([new Uint8Array(10 * 1024 * 1024 + 1)]) });
    await settle();
    expect(container.textContent).toContain('up to 10 MiB');
    expect(renderAsync).not.toHaveBeenCalled();
    expect(actions.stat).not.toHaveBeenCalled();
    expect(container.querySelector('a[download]')).not.toBeNull();
  });

  // 【補足】競合状態（race condition）のテスト。バージョン 1 の描画が終わらないうちにバージョン 2 に切り替え、
  // その後で古い描画が完了しても iframe は表示状態にならず、古い描画先要素は DOM から外れている
  // （古い内容 'STALE CONTENT' が画面に出ない）ことを確認する。新しい描画が完了して初めて visible になる。
  // `let finish!: () => void` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it('discards a pending render when a newer document replaces it', async () => {
    let finish!: () => void;
    let finishCurrent!: () => void;
    let stale!: HTMLElement;
    renderAsync.mockImplementationOnce(
      (_bytes: ArrayBuffer, body: HTMLElement) => {
        stale = body;
        return new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
    );
    renderAsync.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finishCurrent = resolve;
      });
    });
    const frame = render({ artifactVersion: '1' });
    await settle();
    expect(frame.style.visibility).toBe('hidden');
    render({ artifactVersion: '2' });
    await settle();
    stale.textContent = 'STALE CONTENT';
    await act(async () => finish());
    expect(frame.style.visibility).toBe('hidden');
    expect(stale.isConnected).toBe(false);
    await act(async () => finishCurrent());
    expect(frame.style.visibility).toBe('visible');
  });

  // 【補足】Sources（情報源）タブから渡された downloadName が、ダウンロード時のファイル名に使われる。
  it('uses the supplied Sources download name instead of the attachment identifier', async () => {
    render({
      data: new Blob([bytes]),
      workspaceActions: undefined,
      downloadName: 'Source title.docx',
    });
    await settle();
    expect(
      container.querySelector('a[download]')?.getAttribute('download'),
    ).toBe('Source title.docx');
  });

  // 【補足】文書内ブックマーク（href="#bookmark"）のクリックはデフォルト動作（ページ遷移）を止めて
  // scrollIntoView でスクロールに置き換え、target 属性は除去されること、外部リンクの href は外される
  // （href を持つ a は 1 つだけ）こと、iframe の URL が about:blank のまま（遷移していない）ことを確認する。
  it('scrolls internal bookmarks without document navigation and disables external links', async () => {
    renderAsync.mockImplementationOnce(
      async (_bytes: ArrayBuffer, body: HTMLElement) => {
        body.innerHTML =
          '<a href="#bookmark" target="_top">Bookmark</a><span id="bookmark">Target</span><a href="https://example.test/">External</a>';
      },
    );
    const frame = render();
    await settle();
    const doc = frame.contentDocument!;
    const scroll = vi.fn();
    Object.defineProperty(doc.getElementById('bookmark'), 'scrollIntoView', {
      value: scroll,
    });
    const link = doc.querySelector('a')!;
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    act(() => link.dispatchEvent(click));
    expect(click.defaultPrevented).toBe(true);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(link.getAttribute('href')).toBe('#bookmark');
    expect(link.hasAttribute('target')).toBe(false);
    expect(doc.querySelectorAll('a[href]')).toHaveLength(1);
    expect(doc.URL).toBe('about:blank');
  });

  // 【補足】偽のタイマー（vi.useFakeTimers）で 30 秒進め、描画が終わらない場合に「took too long」の
  // タイムアウトエラーになり、描画先要素が外され、ダウンロードは残ることを確認する。その後に遅れて
  // 成功（reject=false）/失敗（reject=true）しても状態は変わらない（遅延完了を無視）。
  // 再試行すると正常に描画され、エラー表示が消え、残っているタイマーが 0 個（リークなし）であることも確認する。
  it.each([false, true])(
    'times out a pending render and ignores its late completion (reject=%s)',
    async (reject) => {
      vi.useFakeTimers();
      let finish!: () => void;
      let stale!: HTMLElement;
      renderAsync.mockImplementationOnce(
        (_bytes: ArrayBuffer, body: HTMLElement) => {
          stale = body;
          return new Promise<void>((resolve, rejectRender) => {
            finish = () =>
              reject ? rejectRender(new Error('Late failure')) : resolve();
          });
        },
      );
      const frame = render();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(renderAsync).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });
      expect(container.textContent).toContain('took too long');
      expect(frame.style.visibility).toBe('hidden');
      expect(stale.isConnected).toBe(false);
      expect(container.querySelector('a[download]')).not.toBeNull();
      await act(async () => finish());
      expect(frame.style.visibility).toBe('hidden');
      expect(container.textContent).toContain('took too long');
      const retry = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Try again',
      )!;
      act(() => retry.click());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(frame.style.visibility).toBe('visible');
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  // 【補足】読み込み中にアンマウントした後で readFileBytes が完了しても、描画（renderAsync）や
  // Blob URL の作成を行わないことを確認する（アンマウント後の state 更新・リソースリークの防止）。
  it('ignores read completion after unmount', async () => {
    let finish!: (value: {
      contentBase64: string;
      offset: number;
      returnedBytes: number;
      sizeBytes: number;
    }) => void;
    actions.readFileBytes.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render();
    await settle();
    act(() => root.render(null));
    await act(async () =>
      finish({
        contentBase64: bytes.toString('base64'),
        offset: 0,
        returnedBytes: bytes.length,
        sizeBytes: bytes.length,
      }),
    );
    expect(renderAsync).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });
});
