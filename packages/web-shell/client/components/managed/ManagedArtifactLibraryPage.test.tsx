// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedArtifactLibraryPage } from './ManagedArtifactLibraryPage';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { artifact } from './managed-tool-result.test-fixtures';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import type {
  ManagedArtifact,
  ManagedToolResultReader,
  ManagedWorkspaceArtifactReader,
} from './managed-tool-result-types';

// 【補足】このファイルの役割: マネージドモードで、ワークスペース内の全セッションが生成した成果物
// （artifact: ツール実行の出力など）を一覧・プレビューする ManagedArtifactLibraryPage.tsx のテスト。
// 次を検証する:
//   - 一覧行にセッション名（不明なら "Session <ID 先頭>" の代替ラベル）・サイズ・利用可否を表示すること
//   - 行の選択時に、そのセッション単位の reader（getArtifact/readRange）経由でプレビューすること
//   - cursor ページングの追記・重複除去・途中失敗時の挙動
//   - 404 エラーの種類（ワークスペース消失 / サーバーで機能無効）に応じたメッセージの出し分け
// 呼び出し元は ManagedSessionsPage.tsx。
// 【補足】other は「既知のセッションに属さず、内容も読めない（unavailable）」成果物のテストデータ。
const other: ManagedArtifact = {
  ...artifact,
  id: 'artifact-2',
  session_id: 'session-unknown',
  byte_length: 6,
  availability: 'unavailable',
};

// 【補足】セッション一覧（タイトル解決に使う）の要約データを作るファクトリ。
function session(sessionId: string, title: string): ManagedAgentSessionSummary {
  return {
    sessionId,
    title,
    createdAt: 1,
    admittedAt: 1,
    updatedAt: 1,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
  };
}

// 【補足】listArtifacts の 1 ページ分の応答を作る。availability が 'available' の成果物だけ内容読み取りを許可する。
// `hasMore = false` のように既定値付き引数は Java のオーバーロードの代わりによく使われる。
function page(
  data: ManagedArtifact[],
  hasMore = false,
  nextCursor: string | null = null,
) {
  return {
    data: data.map((item) => ({
      artifact: item,
      access: { can_read_content: item.availability === 'available' },
    })),
    hasMore,
    nextCursor,
  };
}

describe('ManagedArtifactLibraryPage', () => {
  let root: Root;
  let container: HTMLDivElement;
  let library: ManagedWorkspaceArtifactReader;
  let reader: ManagedToolResultReader;
  let close: ReturnType<typeof vi.fn>;

  // 【補足】library はワークスペース単位の一覧 API、reader はセッション単位で成果物のメタ情報・内容範囲を読む API。
  // readRange は 'hello' のバイト列から指定範囲を切り出して返す。
  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    close = vi.fn();
    library = {
      listArtifacts: vi.fn().mockResolvedValue(page([artifact, other])),
    };
    reader = {
      canDownload: true,
      getResult: vi.fn(),
      getArtifact: vi
        .fn()
        .mockImplementation(async (sessionId: string, artifactId: string) => ({
          artifact: artifactId === artifact.id ? artifact : other,
          access: { can_read_content: artifactId === artifact.id },
        })),
      listArtifacts: vi.fn(),
      readRange: vi
        .fn()
        .mockImplementation(async (_artifact, offset: number, length: number) =>
          new TextEncoder().encode('hello').slice(offset, offset + length),
        ),
      downloadArtifact: vi.fn().mockResolvedValue(undefined),
    };
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  // 【補足】マイクロタスクを 20 回進め、連鎖する非同期処理（一覧取得→メタ情報取得など）を完了させる。
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  async function render(
    sessions: ManagedAgentSessionSummary[] = [session('session-1', 'Task one')],
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedArtifactLibraryPage
            library={library}
            reader={reader}
            workspaceId="ws-1"
            workspaceLabel="Project"
            clientId="client"
            sessions={sessions}
            onClose={close}
          />
        </I18nProvider>,
      );
      await flush();
    });
  }

  async function click(label: string) {
    const button = [...document.body.querySelectorAll('button')].find(
      (node) => node.textContent === label,
    );
    expect(button).toBeTruthy();
    await act(async () => {
      button!.click();
      await flush();
    });
  }

  // 【補足】aria-pressed 付きボタン（一覧行）のうち、サイズ表示（5 B / 6 B）で対象の成果物の行を見分けて返す。
  function row(id: string) {
    return [...document.body.querySelectorAll('button[aria-pressed]')].find(
      (node) => node.textContent?.includes(id === artifact.id ? '5 B' : '6 B'),
    )!;
  }

  // 【補足】一覧取得の引数（ワークスペース ID・limit 50）、行の表示内容、未知セッションの代替ラベル、
  // 利用不可表示、先頭行のメタ情報取得（getArtifact）を検証。
  it('lists workspace rows with session titles, fallback labels and availability', async () => {
    await render();
    expect(library.listArtifacts).toHaveBeenCalledWith('ws-1', {
      clientId: 'client',
      signal: expect.any(AbortSignal),
      limit: 50,
    });
    expect(document.body.textContent).toContain('Artifact library · Project');
    expect(row(artifact.id).textContent).toContain('stdout · 5 B');
    expect(row(artifact.id).textContent).toContain('Task one');
    expect(row(artifact.id).textContent).not.toContain('Unavailable');
    expect(row(other.id).textContent).toContain('stdout · 6 B');
    const fallback = [...row(other.id).querySelectorAll('span')].find((node) =>
      node.textContent?.startsWith('Session '),
    );
    expect(fallback?.textContent).toBe('Session session-');
    expect(row(other.id).textContent).toContain('Unavailable');
    expect(reader.getArtifact).toHaveBeenCalledWith(
      'session-1',
      'artifact-1',
      expect.objectContaining({ clientId: 'client' }),
    );
  });

  // 【補足】行を選ぶとその成果物のセッション ID で getArtifact を呼び、読み取り権限が無ければ内容（readRange）を
  // 読まずに「利用できない」旨を表示することを検証。
  it('previews the selected row through the session-scoped reader', async () => {
    await render();
    vi.mocked(reader.readRange).mockClear();
    await act(async () => {
      row(other.id).click();
      await flush();
    });
    expect(reader.getArtifact).toHaveBeenCalledWith(
      'session-unknown',
      'artifact-2',
      expect.objectContaining({ clientId: 'client' }),
    );
    expect(document.body.textContent).toContain(
      'Original output is not available to your account.',
    );
    expect(reader.readRange).not.toHaveBeenCalled();
  });

  // 【補足】「Load more」で次ページを cursor 付きで取得し、既存行を残したまま追記、最終ページでボタンが消えることを検証。
  it('appends cursor pages without dropping earlier rows', async () => {
    vi.mocked(library.listArtifacts)
      .mockResolvedValueOnce(page([artifact], true, 'page-2'))
      .mockResolvedValueOnce(page([other]));
    await render();
    await click('Load more');
    expect(library.listArtifacts).toHaveBeenNthCalledWith(
      2,
      'ws-1',
      expect.objectContaining({ cursor: 'page-2', limit: 50 }),
    );
    expect(row(artifact.id).textContent).toContain('stdout · 5 B');
    expect(row(other.id).textContent).toContain('stdout · 6 B');
    expect(document.body.querySelectorAll('button[aria-pressed]')).toHaveLength(
      2,
    );
    expect(
      [...document.body.querySelectorAll('button')].some(
        (node) => node.textContent === 'Load more',
      ),
    ).toBe(false);
  });

  // 【補足】ページをまたいで同じ成果物が返っても 1 行にまとめることを検証。
  it('deduplicates rows repeated across cursor pages', async () => {
    vi.mocked(library.listArtifacts)
      .mockResolvedValueOnce(page([artifact], true, 'page-2'))
      .mockResolvedValueOnce(page([artifact, other]));
    await render();
    await click('Load more');
    expect(document.body.querySelectorAll('button[aria-pressed]')).toHaveLength(
      2,
    );
  });

  // 【補足】次ページ取得中はボタンを無効化し、失敗時はエラー表示しつつ既存行を保ち、ボタンを再度有効にすることを検証。
  it('keeps earlier rows and re-enables Load more when a cursor page fails', async () => {
    let rejectPage: (reason: unknown) => void = () => {};
    vi.mocked(library.listArtifacts)
      .mockResolvedValueOnce(page([artifact], true, 'page-2'))
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectPage = reject;
          }),
      );
    await render();
    const loadMore = () =>
      [...document.body.querySelectorAll('button')].find(
        (node) => node.textContent === 'Load more',
      )!;
    await act(async () => {
      loadMore().click();
      await flush();
    });
    expect(loadMore().disabled).toBe(true);
    await act(async () => {
      rejectPage(new Error('page boom'));
      await flush();
    });
    expect(document.body.textContent).toContain(
      'Could not load the artifact library:',
    );
    expect(document.body.textContent).toContain('page boom');
    expect(loadMore().disabled).toBe(false);
    expect(row(artifact.id).textContent).toContain('stdout · 5 B');
  });

  // 【補足】成果物が 0 件のとき空状態メッセージを表示することを検証。
  it('shows the empty state for a workspace without artifacts', async () => {
    vi.mocked(library.listArtifacts).mockResolvedValue(page([]));
    await render();
    expect(document.body.textContent).toContain(
      'No artifacts have been produced in this workspace yet.',
    );
  });

  // 【補足】404 + workspace_not_found（ワークスペースへのアクセス権が失われた）では「ワークスペースが利用できない」と表示し、
  // 他のメッセージと混同しないことを検証。
  it('answers a revoked workspace grant with the workspace-gone message', async () => {
    vi.mocked(library.listArtifacts).mockRejectedValue(
      new JavaManagedAgentHttpError(404, 'workspace_not_found', 'gone'),
    );
    await render();
    expect(document.body.textContent).toContain(
      'This workspace is no longer available to your account.',
    );
    expect(document.body.textContent).not.toContain(
      'The artifact library is not available on this server.',
    );
    expect(document.body.textContent).not.toContain(
      'No artifacts have been produced',
    );
  });

  // 【補足】404 + artifact_not_found（サーバーのデプロイ設定で機能が無効）では「このサーバーでは利用できない」と表示することを検証。
  it('answers the deployment gate 404 with the unavailable message', async () => {
    vi.mocked(library.listArtifacts).mockRejectedValue(
      new JavaManagedAgentHttpError(404, 'artifact_not_found', 'off'),
    );
    await render();
    expect(document.body.textContent).toContain(
      'The artifact library is not available on this server.',
    );
    expect(document.body.textContent).not.toContain(
      'This workspace is no longer available to your account.',
    );
    expect(document.body.textContent).not.toContain(
      'No artifacts have been produced',
    );
  });

  // 【補足】それ以外のエラーは汎用メッセージにエラー内容を添えて表示することを検証。
  it('surfaces other failures with their message', async () => {
    vi.mocked(library.listArtifacts).mockRejectedValue(new Error('boom'));
    await render();
    expect(document.body.textContent).toContain(
      'Could not load the artifact library:',
    );
    expect(document.body.textContent).toContain('boom');
  });

  // 【補足】Refresh で一覧を再取得し、Close で onClose が呼ばれることを検証。
  it('refreshes the page and closes on demand', async () => {
    await render();
    await click('Refresh');
    expect(library.listArtifacts).toHaveBeenCalledTimes(2);
    await click('Close');
    expect(close).toHaveBeenCalledOnce();
  });
});
