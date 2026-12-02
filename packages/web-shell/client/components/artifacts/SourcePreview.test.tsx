// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionSource } from '@qwen-code/sdk/daemon';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import { ArtifactPanel } from './ArtifactPanel';
import { I18nProvider } from '../../i18n';

// 【補足】このファイルの役割: ArtifactPanel.tsx の 'source' タブ（SourceDetail。セッションが参照した
// 情報源 SessionSource のプレビュー）の単体テスト。ファイル名に対応する SourcePreview.tsx は存在せず、
// ArtifactPanel を source タブ 1 枚だけで描画して検証している。
// 検証の柱: (1) 添付ファイル（attachment）/ワークスペースファイル読み込み失敗時の「再試行」、
// (2) ワークスペースを持たない standalone 接続での添付プレビュー、(3) 所有者（owner）失効・
// ワークスペース変更時に読み込まないこと（別セッションのデータ漏れ防止）、(4) HTML を iframe で実行せず
// テキストとして表示する安全性、(5) URL ソースを取得（fetch）しないこと、(6) ダウンロード用 Blob URL の解放。

// 【補足】mock はテスト間で書き換える共有状態。vi.mock() のファクトリから参照するため vi.hoisted() で作る。
// - current: タブ所有者 owner.isCurrent() の戻り値（false で「所有者が失効した」状態）
// - trusted: false なら useArtifactWorkspaceTarget が undefined を返す（信頼されていないワークスペース）
// - standalone: true ならワークスペース cwd を持たない接続として扱う
// - actions: ワークスペースのファイル読み取り API、sessionActions: セッション添付の読み取り API

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mock = vi.hoisted(() => ({
  current: true,
  trusted: true,
  standalone: false,
  connection: {
    sessionId: 'session-a',
    workspaceCwd: '/workspace',
    capabilities: { features: ['session_sources'] },
  },
  actions: {
    readWorkspaceFile: vi.fn(),
    readFileBytes: vi.fn(),
    stat: vi.fn(),
  },
  sessionActions: { readAttachment: vi.fn() },
}));
// 【補足】daemon-react-sdk は実物を読み込みつつ（original()）、接続情報フックだけ差し替える。
// capabilities.features に 'session_sources' があるので SourceDetail の有効条件を満たす。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useWorkspace: () => ({ capabilities: undefined }),
  useConnection: () => ({
    ...mock.connection,
    workspaceCwd: mock.standalone ? undefined : mock.connection.workspaceCwd,
  }),
}));
// 【補足】ArtifactPanel が読み込むターミナル（xterm 依存）は jsdom で重く無関係なので空コンポーネントにする。
vi.mock('../terminal/TerminalPanel', () => ({ TerminalPanel: () => null }));
const target = {
  workspaceCwd: '/workspace',
  workspaceId: 'owner-a',
  actions: mock.actions,
};
// 【補足】ワークスペース解決フックのモック。trusted かつ cwd があるときだけ、モックの
// actions を持つ target（workspaceId 'owner-a'）を返す。
vi.mock('./useArtifactWorkspaceTarget', async (original) => ({
  ...(await original<typeof import('./useArtifactWorkspaceTarget')>()),
  useArtifactWorkspaceTarget: (cwd: string) =>
    mock.trusted && cwd ? { ...target } : undefined,
}));
let container: HTMLDivElement;
let root: Root;
const owner = { isCurrent: () => mock.current };
// 【補足】locator（情報源の所在: url / attachment / workspace_file）から SessionSource を作る。
// workspace_file のときだけ workspaceCwd を付ける（条件付きスプレッド `...(cond ? {...} : {})` の書き方）。
const source = (locator: SessionSource['locator']): SessionSource => ({
  id: 'source-a',
  title: 'Reference',
  locator,
  kind: locator.type === 'url' ? 'link' : 'file',
  ...(locator.type === 'workspace_file' ? { workspaceCwd: '/workspace' } : {}),
  createdAt: '2026-09-07T00:00:00Z',
  updatedAt: '2026-09-07T00:00:00Z',
});
// 【補足】ArtifactPanel を source タブ 1 枚・それをアクティブにした状態で描画する。
// `as unknown as DaemonSessionActions` は、一部メソッドだけのモックを完全な型として渡すための二段アサーション。
async function render(value: SessionSource) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ArtifactPanel
          artifacts={[]}
          tabs={[
            {
              id: 'source:session-a:source-a',
              kind: 'source',
              title: value.title,
              source: value,
              sourceSessionId: 'session-a',
              workspaceCwd: mock.standalone ? undefined : '/workspace',
              workspaceId: mock.standalone ? undefined : 'owner-a',
              owner,
              sessionActions:
                mock.sessionActions as unknown as DaemonSessionActions,
            },
          ]}
          activeTabId="source:session-a:source-a"
          reviewChanges={[]}
          selectedReviewPath={null}
          onSelectTab={() => {}}
          onCloseTab={() => {}}
          onOpenFilePreview={() => {}}
          onClose={() => {}}
        />
      </I18nProvider>,
    ),
  );
}
// 【補足】毎テストで共有モック状態を既定値に戻し、stat は「20 バイトのファイル」を返すようにする。
beforeEach(() => {
  mock.current = true;
  mock.trusted = true;
  mock.standalone = false;
  mock.connection.workspaceCwd = '/workspace';
  Object.values(mock.actions).forEach((fn) => fn.mockReset());
  mock.sessionActions.readAttachment.mockReset();
  mock.actions.stat.mockResolvedValue({
    type: 'file',
    sizeBytes: 20,
    modifiedMs: 1,
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('source preview', () => {
  // 【補足】standalone 接続で添付の 1 回目の読み込みを失敗させ、エラー表示と「Try again」ボタンが出ること、
  // 押すと再読み込みして内容が表示され、成功後はボタンが消えることを確認する（readAttachment は計 2 回）。
  // btoa() は文字列を base64 にエンコードするブラウザ API（デーモンは添付を base64 で返す）。
  it('offers retry only after attachment loading fails', async () => {
    mock.standalone = true;
    mock.sessionActions.readAttachment
      .mockRejectedValueOnce(new Error('Attachment read failed'))
      .mockResolvedValueOnce({
        data: btoa('Recovered attachment'),
        mimeType: 'text/plain',
      });
    await render(source({ type: 'attachment', attachmentId: 'reference.txt' }));
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Attachment read failed'),
    );
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Try again',
    );
    expect(retry).not.toBeUndefined();
    await act(async () => retry!.click());
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Recovered attachment'),
    );
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent === 'Try again',
      ),
    ).toBe(false);
    expect(mock.sessionActions.readAttachment).toHaveBeenCalledTimes(2);
  });

  // 【補足】上と同じ再試行の流れを、ワークスペースファイル（readWorkspaceFile）の場合で確認する。
  it('offers retry only after workspace file loading fails', async () => {
    mock.actions.readWorkspaceFile
      .mockRejectedValueOnce(new Error('Workspace read failed'))
      .mockResolvedValueOnce({
        content: 'Recovered workspace file',
        truncated: false,
      });
    await render(
      source({ type: 'workspace_file', workspacePath: 'reference.txt' }),
    );
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Workspace read failed'),
    );
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Try again',
    );
    expect(retry).not.toBeUndefined();
    await act(async () => retry!.click());
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Recovered workspace file'),
    );
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent === 'Try again',
      ),
    ).toBe(false);
    expect(mock.actions.readWorkspaceFile).toHaveBeenCalledTimes(2);
  });

  // 【補足】it.each で MIME タイプごとに同じテストを回す（%s に値が入る）。standalone 接続では
  // 添付のバイト列だけでプレビューし、ワークスペース API（stat / readWorkspaceFile / readFileBytes）を
  // 一切呼ばないこと、text/html でも iframe で描画せず <script> をテキストとして表示することを確認する。
  // setTimeout(0) を act 内で待つのは、非同期の Blob 読み取り後の state 更新を反映させるため。
  it.each(['text/plain', 'text/html'])(
    'previews standalone attachment bytes as %s without workspace access',
    async (mimeType) => {
      mock.standalone = true;
      mock.sessionActions.readAttachment.mockResolvedValue({
        data: btoa('<script>STANDALONE_SOURCE_BYTES</script>'),
        mimeType,
      });
      await render(
        source({
          type: 'attachment',
          attachmentId:
            mimeType === 'text/html' ? 'reference.html' : 'reference.txt',
        }),
      );
      expect(mock.sessionActions.readAttachment).toHaveBeenCalledOnce();
      await vi.waitFor(async () => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(container.textContent).toContain('STANDALONE_SOURCE_BYTES');
      });
      expect(container.querySelector('iframe')).toBeNull();
      expect(mock.actions.stat).not.toHaveBeenCalled();
      expect(mock.actions.readWorkspaceFile).not.toHaveBeenCalled();
      expect(mock.actions.readFileBytes).not.toHaveBeenCalled();
    },
  );

  // 【補足】所有者が失効（isCurrent() が false）したタブでは「no longer available」を表示し、
  // 添付の読み込み自体を行わないことを確認する。
  it('rejects standalone attachment access after its owner is revoked', async () => {
    mock.standalone = true;
    mock.current = false;
    await render(source({ type: 'attachment', attachmentId: 'reference.txt' }));
    expect(container.textContent).toContain('no longer available');
    expect(mock.sessionActions.readAttachment).not.toHaveBeenCalled();
  });

  // 【補足】「大きいファイル」判定（1 MiB 超でソース表示をデフォルトにする）が、デコード後の
  // UTF-8 サイズではなく元のバイト数で行われることを確認する。512Ki 文字を BOM 付き UTF-16LE にすると
  // 約 1 MiB + 2 バイト（上限超）だが、UTF-8 に直すと 512 KiB（上限内）になる差を利用している。
  // 期待結果: 「File is large.」の案内と、ソース表示用の CodeMirror エディタ（.cm-editor）が出る。
  it('uses original attachment bytes rather than decoded UTF-8 size for the preview limit', async () => {
    const content = 'a'.repeat(512 * 1024);
    const bytes = Buffer.from('\uFEFF' + content, 'utf16le');
    mock.sessionActions.readAttachment.mockResolvedValue({
      data: bytes.toString('base64'),
      mimeType: 'text/markdown',
    });
    await render(source({ type: 'attachment', attachmentId: 'large.md' }));
    await vi.waitFor(() => {
      expect(container.textContent).toContain('File is large.');
      expect(container.querySelector('.cm-editor')).not.toBeNull();
    });
  });

  // 【補足】URL ソースはメタデータと「Open original」リンクを表示するだけで、iframe による埋め込みや
  // ファイル/添付の読み込みを行わないことを確認する（外部ページを勝手に取得しない）。
  it('opens URL metadata without fetching it', async () => {
    await render(source({ type: 'url', url: 'https://example.com/docs#part' }));
    expect(
      container.querySelector('a[href="https://example.com/docs#part"]')
        ?.textContent,
    ).toBe('Open original');
    expect(container.querySelector('iframe')).toBeNull();
    expect(mock.actions.readWorkspaceFile).not.toHaveBeenCalled();
    expect(mock.sessionActions.readAttachment).not.toHaveBeenCalled();
  });
  // 【補足】ワークスペースの HTML ファイルを iframe で実行せず、ソースのテキストとして表示することを確認する
  // （スクリプト実行による XSS を防ぐ）。読み取りは maxBytes 256 KiB 指定であること、
  // エディタ領域の直前のヘッダーにファイルパスが表示されることも確認する。
  it('renders source HTML as text without executing an iframe', async () => {
    mock.actions.readWorkspaceFile.mockResolvedValue({
      content: '<script>window.shouldNotRun = true</script>',
      truncated: false,
    });
    await render(
      source({ type: 'workspace_file', workspacePath: 'input.html' }),
    );
    expect(mock.actions.readWorkspaceFile).toHaveBeenCalledWith('input.html', {
      maxBytes: 256 * 1024,
    });
    expect(container.querySelector('iframe')).toBeNull();
    expect(container.textContent).toContain('window.shouldNotRun');
    const viewport = container
      .querySelector('.cm-editor')
      ?.closest('.relative');
    expect(viewport?.previousElementSibling?.textContent).toContain(
      'input.html',
    );
  });
  // 【補足】前半: 接続中のワークスペース cwd がソースの作成時と異なる場合、読み込まずに
  // 「no longer available」を表示する。後半: ワークスペースが信頼されていない（trusted=false で
  // target が得られない）場合、添付も読み込まない。いずれも「読む前に拒否する」ことが要件。
  // 【推測】テスト名の "revoked owner" は後半の「ワークスペース所有者が無効」状態を指している
  // （mock.current ではなく mock.trusted で再現している）。
  it('rejects a changed workspace and revoked owner without reading', async () => {
    mock.connection.workspaceCwd = '/different';
    await render(
      source({ type: 'workspace_file', workspacePath: 'input.html' }),
    );
    expect(container.textContent).toContain('no longer available');
    expect(mock.actions.stat).not.toHaveBeenCalled();
    mock.connection.workspaceCwd = '/workspace';
    mock.trusted = false;
    await render(source({ type: 'attachment', attachmentId: 'image.png' }));
    expect(mock.sessionActions.readAttachment).not.toHaveBeenCalled();
  });
  // 【補足】プレビューできないバイナリ添付（application/octet-stream）について、
  // 1. URL.createObjectURL で作った Blob URL を href とするダウンロードリンクが 1 つだけ、
  //    ソースのヘッダー（パス表示 span の親要素）内に置かれること
  // 2. 描画を外す（アンマウント）と URL.revokeObjectURL で Blob URL が解放される（メモリリーク防止）こと
  // を確認する。jsdom には createObjectURL が無いので Object.defineProperty で差し込んでいる。
  it('places attachment download in the source header and revokes its blob URL', async () => {
    const create = vi.fn(() => 'blob:source-test');
    const revoke = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: create,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: revoke,
    });
    mock.sessionActions.readAttachment.mockResolvedValue({
      data: 'AAEC',
      mimeType: 'application/octet-stream',
    });
    await render(source({ type: 'attachment', attachmentId: 'data.bin' }));
    expect(mock.sessionActions.readAttachment).toHaveBeenCalledOnce();
    expect(container.querySelectorAll('a[download]')).toHaveLength(1);
    const download = container.querySelector<HTMLAnchorElement>('a[download]');
    expect(download?.getAttribute('href')).toBe('blob:source-test');
    const sourceHeader = container.querySelector(
      'span[title="data.bin"]',
    )?.parentElement;
    expect(sourceHeader?.contains(download ?? null)).toBe(true);
    await act(async () => root.render(null));
    expect(revoke).toHaveBeenCalledWith('blob:source-test');
  });
});
