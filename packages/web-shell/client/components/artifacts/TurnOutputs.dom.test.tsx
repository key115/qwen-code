// @vitest-environment jsdom
import { WebShellCustomizationProvider } from '../../customization';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

// 【補足】このファイルの役割: TurnOutputs.tsx（チャットの各ターン末尾に出る「成果」カード群）を jsdom 上で実際に描画し、
// ボタンの表示・ラベル・クリック時の挙動を検証する DOM テスト。主な観点:
// - 成果物（artifact）のダウンロード: 表示条件、現在のファイル内容を読み出すこと、二重押し防止、失敗時のトースト、アンマウント時の中断
// - マルチワークスペース: 副ワークスペース（/secondary）の成果物は、その専用クライアント経由で読み、開く要求にも所属を付けること
// - 「Preview」と「Open」のラベル切り替え（HTML / Markdown / 画像 / managed / published などの組み合わせ）
// - ホスト（埋め込み側）の filterArtifact による表示絞り込み、ワークスペースのコンテキストが無い環境での描画
// 純粋なヘルパー関数のテストは TurnOutputs.test.ts 側にある。

// 【補足】vi.hoisted() で作ったモックは、vi.mock() のファクトリ（import より先に実行される）から参照できる。
// readFileBytes / stat は主ワークスペース（/primary）用、secondary* は副ワークスペース用のモック。
// workspaceByCwd は cwd から副ワークスペース用クライアントを引く関数のモック。
const {
  readFileBytes,
  stat,
  secondaryReadFileBytes,
  secondaryReadWorkspaceFile,
  secondaryStat,
  workspaceByCwd,
} = vi.hoisted(() => ({
  readFileBytes: vi.fn(),
  stat: vi.fn(),
  secondaryReadFileBytes: vi.fn(),
  secondaryReadWorkspaceFile: vi.fn(),
  secondaryStat: vi.fn(),
  workspaceByCwd: vi.fn(),
}));

// 【補足】enabled を false にすると「WorkspaceRuntime のコンテキストが無い」状態（useOptionalWorkspaceRuntime が undefined）を再現できる。
const workspaceRuntimeMock = vi.hoisted(() => ({
  enabled: true,
}));

// 【補足】ワークスペースのランタイムを差し替える。主（/primary）と副（/secondary）の 2 つの信頼済み
// ワークスペースがあることを capabilities で広告し、TurnOutputs が workspaceCwd から所属ワークスペースを解決できるようにする。
vi.mock('../../utils/workspace-context.js', () => ({
  useOptionalWorkspaceRuntime: () =>
    workspaceRuntimeMock.enabled
      ? {
          actions: { readFileBytes, stat },
          client: { workspaceByCwd },
          capabilities: {
            workspaceCwd: '/primary',
            workspaces: [
              {
                id: 'primary-id',
                cwd: '/primary',
                primary: true,
                trusted: true,
              },
              {
                id: 'secondary-id',
                cwd: '/secondary',
                primary: false,
                trusted: true,
              },
            ],
          },
        }
      : undefined,
}));

// 【補足】モック定義の後で動的 import（トップレベル await）することで、モック適用済みのモジュールを読み込む。
// styles は CSS Modules のクラス名対応表で、クラス名の付与を検証するテストで使う。
const { TurnOutputs } = await import('./TurnOutputs');
const styles = (await import('./TurnOutputs.module.css')).default;

// 【補足】React に「act() を使うテスト環境である」と伝えるフラグ。無いと act 関連の警告が出る。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】ダウンロード時に URL.createObjectURL へ渡された Blob を記録し、保存内容や MIME タイプを検証するための配列。
const createdBlobs: Blob[] = [];

// 【補足】各テストの前に、ファイル読み出し API の既定の応答を用意する。主は 'abc'（3 バイト）、副は 'secondary'（9 バイト）。
// readFileBytes は base64 で内容を返す API なので btoa でエンコードしている。
// jsdom には URL.createObjectURL / revokeObjectURL が無いため、defineProperty で偽物を差し込む。
beforeEach(() => {
  createdBlobs.length = 0;
  stat.mockResolvedValue({ sizeBytes: 3, modifiedMs: 1 });
  readFileBytes.mockResolvedValue({
    contentBase64: btoa('abc'),
    offset: 0,
    returnedBytes: 3,
    sizeBytes: 3,
  });
  secondaryStat.mockResolvedValue({ sizeBytes: 9, modifiedMs: 2 });
  secondaryReadFileBytes.mockResolvedValue({
    contentBase64: btoa('secondary'),
    offset: 0,
    returnedBytes: 9,
    sizeBytes: 9,
  });
  workspaceByCwd.mockReturnValue({
    readWorkspaceFile: secondaryReadWorkspaceFile,
    readWorkspaceFileBytes: secondaryReadFileBytes,
    fileStat: secondaryStat,
  });
  Object.defineProperty(URL, 'createObjectURL', {
    configurable: true,
    value: vi.fn((blob: Blob) => {
      createdBlobs.push(blob);
      return 'blob:artifact';
    }),
  });
  Object.defineProperty(URL, 'revokeObjectURL', {
    configurable: true,
    value: vi.fn(),
  });
});

// 【補足】DOM を空にし、spy を元に戻し、モックの呼び出し履歴と応答をリセットしてテスト間の影響を無くす。
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  readFileBytes.mockReset();
  stat.mockReset();
  secondaryReadFileBytes.mockReset();
  secondaryReadWorkspaceFile.mockReset();
  secondaryStat.mockReset();
  workspaceByCwd.mockReset();
});

describe('TurnOutputs artifact downloads', () => {
  // 【補足】ワークスペース保存の成果物は、kind に関係なく status が available / changed なら Download ボタンを出すこと。
  // 10 種類 × 2 状態 = 20 件を渡し、折りたたみ時は先頭 3 件分だけ、「more artifacts」で展開すると全件分のボタンが出ることも確認する。
  it('shows Download for available and changed workspace artifact kinds', () => {
    const kinds = [
      'file',
      'link',
      'html',
      'image',
      'video',
      'audio',
      'pdf',
      'notebook',
      'document',
      'other',
    ];
    const artifacts = kinds.flatMap((kind, index) =>
      ['available', 'changed'].map(
        (status) =>
          ({
            id: `artifact-${index}-${status}`,
            kind,
            storage: 'workspace',
            status,
            title: `${kind} ${status} artifact`,
            workspacePath: `output/${kind}`,
          }) as DaemonSessionArtifact,
      ),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={artifacts}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(
      Array.from(container.querySelectorAll('button')).filter(
        (button) => button.textContent?.trim() === 'Download',
      ),
    ).toHaveLength(3);

    const showMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('more artifacts'),
    );
    expect(showMore).toBeTruthy();
    act(() => {
      showMore?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(
      Array.from(container.querySelectorAll('button')).filter(
        (button) => button.textContent?.trim() === 'Download',
      ),
    ).toHaveLength(artifacts.length);

    act(() => root.unmount());
  });

  // 【補足】changed（記録後に変更された）成果物のダウンロードでは、記録時のサイズ情報（metadata の 2 バイト）ではなく
  // 現在のファイルを stat → readFileBytes（256 KiB ずつ）で読み出して保存すること。
  // 保存ファイル名はパスの末尾（report.pdf）、Blob の MIME は成果物の mimeType、内容は読み出した 'abc' になることを確認する。
  // <a>.click() は jsdom でナビゲーションしないよう spy で無効化し、呼ばれた回数と download 属性だけ確認している。
  it('downloads current changed workspace bytes with the artifact basename', async () => {
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'artifact-1',
                kind: 'pdf',
                storage: 'workspace',
                status: 'changed',
                title: 'Report',
                sizeBytes: 3,
                metadata: { 'qwen.workspace.sizeBytes': 2 },
                workspacePath: 'reports/report.pdf',
                mimeType: 'application/pdf',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    await act(async () => {
      const download = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Download',
      );
      download?.click();
      await Promise.resolve();
    });

    expect(readFileBytes).toHaveBeenCalledWith('reports/report.pdf', {
      offset: 0,
      maxBytes: 256 * 1024,
    });
    expect(click).toHaveBeenCalledOnce();
    expect(click.mock.instances[0]?.download).toBe('report.pdf');
    expect(createdBlobs[0]?.type).toBe('application/pdf');
    const savedContent = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(createdBlobs[0]!);
    });
    expect(savedContent).toBe('abc');

    act(() => root.unmount());
  });

  // 【補足】副ワークスペース（/secondary）の成果物は workspaceByCwd('/secondary') で得た専用クライアント経由で読み、
  // 主ワークスペースの readFileBytes を使わないこと（別ワークスペースのファイルを誤って読まないための境界）。
  // StrictMode で包み、開発時の二重実行（effect の再実行）があってもダウンロードが 1 回だけになることも確認する。
  it('routes a secondary workspace download through its qualified client', async () => {
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <StrictMode>
          <I18nProvider language="en">
            <TurnOutputs
              turnId="turn-secondary"
              workspaceCwd="/secondary"
              changes={[]}
              artifacts={[
                {
                  id: 'secondary-artifact',
                  kind: 'file',
                  storage: 'workspace',
                  status: 'available',
                  title: 'Secondary report',
                  workspacePath: 'report.txt',
                } as DaemonSessionArtifact,
              ]}
              scheduledTasks={[]}
              onReviewChanges={() => {}}
              onOpenArtifact={() => {}}
              onOpenScheduledTask={() => {}}
            />
          </I18nProvider>
        </StrictMode>,
      );
    });

    await act(async () => {
      const download = Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Download',
      );
      download?.click();
      await Promise.resolve();
    });

    expect(workspaceByCwd).toHaveBeenCalledWith('/secondary');
    expect(secondaryReadFileBytes).toHaveBeenCalledWith('report.txt', {
      offset: 0,
      maxBytes: 256 * 1024,
    });
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledOnce();

    act(() => root.unmount());
  });

  // 【補足】workspaceCwd が既知のワークスペースに解決できない場合、Download を出さず、主ワークスペースへフォールバックして読むこともしないこと。
  it('hides Download when the artifact workspace cannot be resolved', () => {
    workspaceByCwd.mockReturnValue(undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-unknown"
            workspaceCwd="/unknown"
            changes={[]}
            artifacts={[
              {
                id: 'unknown-artifact',
                kind: 'file',
                storage: 'workspace',
                status: 'available',
                title: 'Unknown report',
                workspacePath: 'report.txt',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Download',
      ),
    ).toBeUndefined();
    expect(readFileBytes).not.toHaveBeenCalled();
    expect(secondaryReadFileBytes).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  // 【補足】副ワークスペースのターンで、差分レビュー・成果物・スケジュールタスクの各カードを押したとき、
  // onOpenRequest に渡す要求すべてに workspaceCwd と workspaceId（所属ワークスペース）が付くこと。
  // スケジュールタスク自体にも workspaceId が付与される。右パネルが正しいワークスペースで開くために必要。
  it('stamps secondary ownership onto every panel open request', () => {
    const onOpenRequest = vi.fn();
    const artifact = {
      id: 'secondary-artifact',
      kind: 'file',
      storage: 'workspace',
      status: 'available',
      title: 'Secondary artifact',
      workspacePath: 'report.txt',
    } as DaemonSessionArtifact;
    const scheduledTask = {
      id: 'secondary-task',
      toolCallId: 'task-call',
      title: 'Secondary schedule',
      cron: '0 9 * * *',
      prompt: 'secondary only',
      recurring: true,
      durable: true,
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-secondary"
            workspaceCwd="/secondary"
            changes={[
              {
                path: 'changed.ts',
                status: 'modified',
                toolCallId: 'change-call',
                isArtifact: false,
                diffs: [],
              },
            ]}
            artifacts={[artifact]}
            scheduledTasks={[scheduledTask]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    act(() => {
      container
        .querySelector<HTMLButtonElement>('button[title="changed.ts"]')
        ?.click();
      container
        .querySelector<HTMLElement>('[title="report.txt"]')
        ?.querySelector('button')
        ?.click();
      container
        .querySelector<HTMLButtonElement>('button[title="Secondary schedule"]')
        ?.click();
    });

    expect(onOpenRequest).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        kind: 'review',
        workspaceCwd: '/secondary',
        workspaceId: 'secondary-id',
      }),
    );
    expect(onOpenRequest).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        kind: 'artifact',
        artifact,
        workspaceCwd: '/secondary',
        workspaceId: 'secondary-id',
      }),
    );
    expect(onOpenRequest).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        kind: 'scheduled_task',
        task: expect.objectContaining({
          id: 'secondary-task',
          workspaceId: 'secondary-id',
        }),
        workspaceCwd: '/secondary',
        workspaceId: 'secondary-id',
      }),
    );

    act(() => root.unmount());
  });

  // 【補足】ダウンロード中はボタンを無効化して「Downloading」表示にし、二度押ししても stat は 1 回しか呼ばれないこと。
  // stat を手動で reject させて失敗させると、ボタンが再度有効になり、onError（トースト表示用コールバック）に
  // 「Download failed: read denied」が渡ることを確認する。rejectStat は Promise を外から失敗させるための関数。
  it('disables repeated downloads and reports failures through the toast callback', async () => {
    let rejectStat: ((error: Error) => void) | undefined;
    stat.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectStat = reject;
      }),
    );
    const onError = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'artifact-1',
                kind: 'file',
                storage: 'workspace',
                status: 'available',
                title: 'Report',
                workspacePath: 'report.txt',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
            onError={onError}
          />
        </I18nProvider>,
      );
    });

    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    act(() => download?.click());
    expect(download?.disabled).toBe(true);
    expect(download?.textContent).toContain('Downloading');

    act(() => download?.click());
    expect(stat).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectStat?.(new Error('read denied'));
      await Promise.resolve();
    });
    expect(download?.disabled).toBe(false);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Download failed: read denied' }),
      'Download failed: read denied',
    );

    act(() => root.unmount());
  });

  // 【補足】Download を出すのはワークスペース保存・利用可能・パスありの成果物だけ。
  // managed 保存、pending / missing 状態、workspacePath 無しの成果物には出さない（5 件中 1 件だけ）ことを確認する。
  it('does not show Download for managed, unavailable, or pathless artifacts', () => {
    const artifacts = [
      {
        id: 'workspace-1',
        kind: 'file',
        storage: 'workspace',
        status: 'available',
        title: 'workspace artifact',
        workspacePath: 'output/file.txt',
      },
      {
        id: 'managed-1',
        kind: 'file',
        storage: 'managed',
        status: 'available',
        title: 'managed artifact',
        workspacePath: 'output/managed.txt',
      },
      {
        id: 'pending-1',
        kind: 'file',
        storage: 'workspace',
        status: 'pending',
        title: 'pending artifact',
        workspacePath: 'output/pending.txt',
      },
      {
        id: 'missing-1',
        kind: 'file',
        storage: 'workspace',
        status: 'missing',
        title: 'missing artifact',
        workspacePath: 'output/missing.txt',
      },
      {
        id: 'pathless-1',
        kind: 'file',
        storage: 'workspace',
        status: 'available',
        title: 'pathless artifact',
      },
    ] as DaemonSessionArtifact[];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={artifacts}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const showMore = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.includes('more artifacts'),
    );
    expect(showMore).toBeTruthy();
    act(() => {
      showMore?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(
      Array.from(container.querySelectorAll('button')).filter(
        (button) => button.textContent?.trim() === 'Download',
      ),
    ).toHaveLength(1);

    act(() => root.unmount());
  });

  // 【補足】読み出し中にカードがアンマウントされた場合、後から読み出しが完了しても保存（<a>.click()）を行わないこと。
  // readFileBytes の Promise を保留しておき、アンマウント後に resolve させて確認する。
  // `await Promise.resolve()` を重ねるのは、非同期処理のマイクロタスクを数段進めるため。
  it('cancels the read and skips the save when the card unmounts mid-download', async () => {
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});
    let resolveRead: ((value: unknown) => void) | undefined;
    readFileBytes.mockReturnValue(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'artifact-1',
                kind: 'file',
                storage: 'workspace',
                status: 'available',
                title: 'Report',
                workspacePath: 'report.txt',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    act(() => download?.click());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(readFileBytes).toHaveBeenCalledTimes(1);

    act(() => root.unmount());

    await act(async () => {
      resolveRead?.({
        contentBase64: btoa('abc'),
        offset: 0,
        returnedBytes: 3,
        sizeBytes: 3,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(click).not.toHaveBeenCalled();
  });

  // 【補足】ファイルが見つからない（missing）成果物の Open ボタンは無効化され、押しても onOpenArtifact が呼ばれないこと。
  // パスは本文に表示せず、親要素の title（ツールチップ）にだけ「File not found in the workspace · パス」として出す。
  // 無効化されたボタンはツールチップが出ないため、親要素に title を付けていると考えられる【推測】。
  it('disables Open for a missing workspace artifact without showing its path', () => {
    const onOpenArtifact = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-missing"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'missing-artifact',
                kind: 'file',
                storage: 'workspace',
                status: 'missing',
                title: 'Missing report',
                workspacePath: 'w/agent/report.csv',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={onOpenArtifact}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const open = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Open',
    );
    expect(open?.disabled).toBe(true);
    expect(open?.querySelector('svg')).not.toBeNull();
    expect(container.textContent).not.toContain('w/agent/report.csv');
    expect(open?.title).toBe('');
    expect(open?.parentElement?.title).toBe(
      'File not found in the workspace · w/agent/report.csv',
    );

    act(() => open?.click());
    expect(onOpenArtifact).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  // 【補足】描画可能な HTML 成果物のボタンは「Open」ではなく目のアイコン付きの「Preview」になり、
  // 押すと kind: 'artifact' の開く要求（右パネルのプレビュータブ）が出ること。
  it('labels a rendered HTML artifact Preview and opens the preview tab', () => {
    const onOpenRequest = vi.fn();
    const onOpenArtifact = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-html"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'html-artifact',
                kind: 'html',
                storage: 'workspace',
                status: 'available',
                title: 'ask-details.html',
                workspacePath: '.qwen/tmp/ask-details.html',
                mimeType: 'text/html',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={onOpenArtifact}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const preview = buttons.find(
      (button) => button.textContent?.trim() === 'Preview',
    );
    expect(preview).toBeDefined();
    expect(preview?.disabled).toBe(false);
    // The rendered action carries the eye icon, not the external-link icon.
    // 描画できる成果物のボタンには、外部リンクのアイコンではなく目のアイコンが付く。
    expect(preview?.querySelector('svg.lucide-eye')).not.toBeNull();
    expect(
      preview?.querySelector('svg.lucide-square-arrow-out-up-right'),
    ).toBeNull();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeUndefined();

    act(() => preview?.click());
    expect(onOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'artifact',
        artifactId: 'html-artifact',
      }),
    );

    act(() => root.unmount());
  });

  // 【補足】CSV のように描画対象でない成果物は「Open」のままで、「Preview」は出さないこと。
  it('keeps Open for a non-rendered artifact', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-csv"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'csv-artifact',
                kind: 'file',
                storage: 'workspace',
                status: 'available',
                title: 'report.csv',
                workspacePath: 'reports/report.csv',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeDefined();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Preview'),
    ).toBeUndefined();

    act(() => root.unmount());
  });

  // 【補足】.md / .markdown の成果物も「Preview」ラベルになることを、拡張子ごとにパラメータ化して確認する。
  it.each(['notes.md', 'notes.markdown'])(
    'labels a rendered Markdown artifact Preview (%s)',
    (workspacePath) => {
      // Markdown reaches `rendered` only through isRenderedFilePath, so pin the
      // label itself: dropping .md/.markdown from that predicate must red this.
      // 日本語
      // Markdown が「描画可能」と判定される経路は isRenderedFilePath だけなので、ラベルそのものを固定して検証する。
      // その判定から .md/.markdown を外したら、このテストが失敗（red）しなければならない。
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(
          <I18nProvider language="en">
            <TurnOutputs
              turnId="turn-markdown"
              workspaceCwd="/primary"
              changes={[]}
              artifacts={[
                {
                  id: 'markdown-artifact',
                  kind: 'file',
                  storage: 'workspace',
                  status: 'available',
                  title: workspacePath,
                  workspacePath,
                } as DaemonSessionArtifact,
              ]}
              scheduledTasks={[]}
              onReviewChanges={() => {}}
              onOpenArtifact={() => {}}
              onOpenScheduledTask={() => {}}
            />
          </I18nProvider>,
        );
      });

      const buttons = Array.from(container.querySelectorAll('button'));
      const preview = buttons.find(
        (button) => button.textContent?.trim() === 'Preview',
      );
      expect(preview).toBeDefined();
      expect(preview?.querySelector('svg.lucide-eye')).not.toBeNull();
      expect(
        buttons.find((button) => button.textContent?.trim() === 'Open'),
      ).toBeUndefined();

      act(() => root.unmount());
    },
  );

  // 【補足】HTML でもファイルが missing なら Preview ボタンは無効化され、押しても開く要求が出ないこと。
  it('disables Preview for a missing HTML artifact', () => {
    const onOpenRequest = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-html-missing"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'html-missing',
                kind: 'html',
                storage: 'workspace',
                status: 'missing',
                title: 'ask-details.html',
                workspacePath: '.qwen/tmp/ask-details.html',
                mimeType: 'text/html',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const preview = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Preview',
    );
    expect(preview?.disabled).toBe(true);
    act(() => preview?.click());
    expect(onOpenRequest).not.toHaveBeenCalled();

    act(() => root.unmount());
  });

  // 【補足】言語を zh-CN にすると Preview ラベルが中国語（预览）に翻訳されること（i18n の確認）。
  it('labels a rendered HTML artifact Preview in zh-CN', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="zh-CN">
          <TurnOutputs
            turnId="turn-html-zh"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'html-artifact-zh',
                kind: 'html',
                storage: 'workspace',
                status: 'available',
                title: 'ask-details.html',
                workspacePath: '.qwen/tmp/ask-details.html',
                mimeType: 'text/html',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const preview = buttons.find(
      (button) => button.textContent?.trim() === '预览',
    );
    expect(preview).toBeDefined();
    expect(preview?.querySelector('svg.lucide-eye')).not.toBeNull();

    act(() => root.unmount());
  });

  // 【補足】拡張子の無いパスでも MIME が image/png なら画像として「Preview」になること。
  it('labels an image artifact identified by mime alone Preview', () => {
    // The panel renders an image/* mime even when the path has no extension;
    // the card must agree rather than fall back to Open.
    // 日本語
    // パネルは、パスに拡張子が無くても MIME が image/* なら画像を描画する。
    // カード側もそれと一致させ、「Open」にフォールバックしてはならない。
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-image-mime"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'image-mime-artifact',
                kind: 'image',
                storage: 'workspace',
                status: 'available',
                title: 'diagram',
                workspacePath: 'out/diagram',
                mimeType: 'image/png',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Preview'),
    ).toBeDefined();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeUndefined();

    act(() => root.unmount());
  });

  // 【補足】MIME に charset パラメータが付いた HTML でも「Preview」になること。
  it('labels an HTML artifact with a charset mime parameter Preview', () => {
    // text/html; charset=utf-8 normalises to text/html, which the panel
    // renders; the card must not keep Open on the raw parameterised string.
    // 日本語
    // text/html; charset=utf-8 は text/html に正規化され、パネルはそれを描画する。
    // パラメータ付きの生の文字列のせいで、カードが「Open」のままになってはならない。
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-html-charset"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'html-charset-artifact',
                kind: 'file',
                storage: 'workspace',
                status: 'available',
                title: 'page-param',
                workspacePath: 'out/page-param',
                mimeType: 'text/html; charset=utf-8',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Preview'),
    ).toBeDefined();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeUndefined();

    act(() => root.unmount());
  });

  // 【補足】外部 URL 保存の画像は、パネルで中身を描画しないので「Open」のままであること。
  it('keeps Open for an external-URL image that only shows metadata', () => {
    // record_artifact accepts an image with a url and no workspace path, which
    // lands as storage:'external_url'. The panel shows metadata and an Open
    // link for it (no rendered preview), so the card must not promise Preview.
    // 日本語
    // record_artifact ツールは、url があってワークスペースパスの無い画像も受け付け、それは storage:'external_url' として記録される。
    // パネルはそれに対してメタデータと「Open」リンクを表示するだけ（描画プレビューは無い）なので、
    // カードが「Preview」を約束してはならない。
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-external-image"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'external-image-artifact',
                kind: 'image',
                storage: 'external_url',
                status: 'available',
                title: 'External diagram',
                url: 'https://example.com/diagram.png',
                mimeType: 'image/png',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeDefined();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Preview'),
    ).toBeUndefined();

    act(() => root.unmount());
  });

  // 【補足】managed 保存の画像は、既定のパネルではメタデータしか表示できないので「Open」のままであること。
  // 開く要求には managedId が含まれることも確認する。
  it('keeps Open for a managed artifact that only shows metadata', () => {
    // record_artifact accepts {kind:'image', managedId, mimeType} which lands as
    // storage:'managed'. The default panel shows only metadata and the managed
    // ID (no content), so the card must not promise Preview without a host.
    // 日本語
    // record_artifact は {kind:'image', managedId, mimeType} を受け付け、それは storage:'managed' として記録される。
    // 既定のパネルはメタデータと managed ID しか表示しない（中身は出さない）ので、
    // ホストが描画を引き受けていない限り、カードが「Preview」を約束してはならない。
    const onOpenRequest = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-managed-image"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'managed-image-artifact',
                kind: 'image',
                storage: 'managed',
                status: 'available',
                title: 'Diagram',
                managedId: 'ext-123',
                mimeType: 'image/png',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const open = buttons.find(
      (button) => button.textContent?.trim() === 'Open',
    );
    expect(open).toBeDefined();
    expect(open?.disabled).toBe(false);
    expect(open?.querySelector('svg.lucide-eye')).toBeNull();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Preview'),
    ).toBeUndefined();

    // The open path is unchanged: still a plain artifact panel request.
    // 開く経路は変わらず、通常の成果物パネルへの要求のままである。
    act(() => open?.click());
    expect(onOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'artifact',
        artifactId: 'managed-image-artifact',
        managedId: 'ext-123',
      }),
    );

    act(() => root.unmount());
  });

  // 【補足】ホストが hostOwnsArtifactPreview: true（成果物プレビューを自前で描画する）を宣言した場合は、
  // managed 保存の画像でも「Preview」になること。WebShellCustomizationProvider でホスト設定を注入している。
  it('labels a managed artifact Preview when the host claims the preview', () => {
    // An embedding host that claims right-panel opens may render the managed
    // artifact itself, so Preview is truthful in that case.
    // 日本語
    // 右パネルで開く処理を引き受ける埋め込みホストは、managed 成果物を自前で描画できるので、
    // その場合は「Preview」と表示しても嘘にならない。
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <WebShellCustomizationProvider
          value={{ hostOwnsArtifactPreview: true }}
        >
          <I18nProvider language="en">
            <TurnOutputs
              turnId="turn-managed-host"
              workspaceCwd="/primary"
              changes={[]}
              artifacts={[
                {
                  id: 'managed-image-artifact',
                  kind: 'image',
                  storage: 'managed',
                  status: 'available',
                  title: 'Diagram',
                  managedId: 'ext-123',
                  mimeType: 'image/png',
                } as DaemonSessionArtifact,
              ]}
              scheduledTasks={[]}
              onReviewChanges={() => {}}
              onOpenArtifact={() => {}}
              onOpenScheduledTask={() => {}}
            />
          </I18nProvider>
        </WebShellCustomizationProvider>,
      );
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const preview = buttons.find(
      (button) => button.textContent?.trim() === 'Preview',
    );
    expect(preview).toBeDefined();
    expect(preview?.querySelector('svg.lucide-eye')).not.toBeNull();
    expect(
      buttons.find((button) => button.textContent?.trim() === 'Open'),
    ).toBeUndefined();

    act(() => root.unmount());
  });

  // 【補足】published（公開済み）成果物は、metadata.artifactType が web_preview_snapshot（保存済みスナップショット）のときだけ「Preview」、
  // それ以外は URL のスキーム（file: / https:）に関係なく「Open」になることをパラメータ化して確認する。
  it.each([
    ['file:///tmp/diagram.html', false, 'Open'],
    ['file:///tmp/diagram.html', true, 'Preview'],
    ['https://example.com/diagram.html', false, 'Open'],
    ['https://example.com/diagram.html', true, 'Preview'],
  ])(
    'labels a published artifact (url=%s, snapshot=%s) %s',
    (url, snapshot, label) => {
      // Only a saved web-preview snapshot promises Preview; a live preview
      // tab also needs the webPreview panel and an accepted URL, which the
      // card cannot verify, so any other publication keeps Open regardless
      // of its URL scheme.
      // 日本語
      // 「Preview」を約束できるのは、保存済みの Web プレビューのスナップショットだけである。
      // ライブプレビューのタブには webPreview パネルと受け入れ可能な URL も必要だが、カードからはそれを確認できない。
      // そのため、それ以外の公開物は URL のスキームに関係なく「Open」のままにする。
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(
          <I18nProvider language="en">
            <TurnOutputs
              turnId="turn-published"
              workspaceCwd="/primary"
              changes={[]}
              artifacts={[
                {
                  id: 'published-artifact',
                  kind: 'html',
                  storage: 'published',
                  status: 'available',
                  title: 'diagram.html',
                  url,
                  ...(snapshot
                    ? { metadata: { artifactType: 'web_preview_snapshot' } }
                    : {}),
                } as DaemonSessionArtifact,
              ]}
              scheduledTasks={[]}
              onReviewChanges={() => {}}
              onOpenArtifact={() => {}}
              onOpenScheduledTask={() => {}}
            />
          </I18nProvider>,
        );
      });

      const buttons = Array.from(container.querySelectorAll('button'));
      expect(
        buttons.find((button) => button.textContent?.trim() === label),
      ).toBeDefined();
      expect(
        buttons.find(
          (button) =>
            button.textContent?.trim() ===
            (label === 'Preview' ? 'Open' : 'Preview'),
        ),
      ).toBeUndefined();

      act(() => root.unmount());
    },
  );

  // 【補足】status が changed の成果物だけに「Modified since recorded（記録後に変更あり）」の注記を付けること。
  // available の成果物には付かないことを、メタ情報要素（styles.artifactMeta）の並びで確認する。
  it('marks only changed workspace artifacts as modified since recorded', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-changed"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={(['available', 'changed'] as const).map(
              (status) =>
                ({
                  id: `${status}-artifact`,
                  kind: 'file',
                  storage: 'workspace',
                  status,
                  title: `${status}.csv`,
                  workspacePath: `reports/${status}.csv`,
                }) as DaemonSessionArtifact,
            )}
            scheduledTasks={[]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(
      Array.from(
        container.querySelectorAll(`.${styles.artifactMeta}`),
        (meta) => meta.textContent?.includes('Modified since recorded'),
      ),
    ).toEqual([false, true]);

    act(() => root.unmount());
  });

  // 【補足】リンク成果物は右パネルではなく外部オープナーで開くこと。
  // window.__TAURI__ を偽装してデスクトップアプリ（Tauri）環境を再現し、クリックで plugin:opener|open_url が呼ばれることを確認する。
  // <a> には target="_blank" と rel="noopener noreferrer"（開いた先のページから元ページを操作させないための安全策）が付く。
  // onOpenRequest / onOpenArtifact（パネルで開く経路）は呼ばれないこと。
  it('opens a recorded link through the external opener instead of the panel', () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    (window as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke } };
    const onOpenRequest = vi.fn();
    const onOpenArtifact = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-link"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              {
                id: 'recorded-link',
                kind: 'link',
                storage: 'external_url',
                status: 'available',
                title: 'Recorded link',
                url: 'https://platform.example.com/detail?id=7',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={onOpenArtifact}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    // The card keeps a single control: the address it opens.
    // カードの操作要素は 1 つだけ（開く先のアドレスへのリンク）にする。
    expect(container.querySelectorAll('button, a')).toHaveLength(1);
    const link = container.querySelector('a');
    expect(link?.textContent?.trim()).toBe('Open');
    expect(link?.getAttribute('href')).toBe(
      'https://platform.example.com/detail?id=7',
    );
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');

    act(() => {
      link?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', {
      url: 'https://platform.example.com/detail?id=7',
    });
    expect(onOpenRequest).not.toHaveBeenCalled();
    expect(onOpenArtifact).not.toHaveBeenCalled();

    act(() => root.unmount());
    delete (window as { __TAURI__?: unknown }).__TAURI__;
  });

  // 【補足】ワークスペースのファイル成果物はタイトル（title）ではなくファイル名（パスの末尾）で表示し、
  // ツールチップ・Download の title・開く要求の title にもファイル名を使うこと。
  // 一方、リンク成果物はファイル名が無いので title（Table details）をそのまま表示する。中国語を含む名前でも崩れないことを確認する。
  it('shows a workspace file by its filename and keeps a link title', () => {
    const onOpenRequest = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const workspaceArtifact = {
      id: 'pptx',
      kind: 'document',
      storage: 'workspace',
      status: 'available',
      title: 'artifact_test 节点创建报告 PPT',
      workspacePath: 'w/agent/artifact_test_节点创建报告.pptx',
    } as DaemonSessionArtifact;

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-1"
            workspaceCwd="/primary"
            changes={[]}
            artifacts={[
              workspaceArtifact,
              {
                id: 'link-1',
                kind: 'link',
                storage: 'external_url',
                status: 'available',
                title: 'Table details',
                url: 'https://example.com/orders',
              } as DaemonSessionArtifact,
            ]}
            scheduledTasks={[]}
            onOpenRequest={onOpenRequest}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    expect(container.textContent).toContain('artifact_test_节点创建报告.pptx');
    expect(container.textContent).not.toContain(
      'artifact_test 节点创建报告 PPT',
    );
    expect(container.textContent).toContain('Table details');
    expect(
      container.querySelector('[title="artifact_test_节点创建报告.pptx"]'),
    ).not.toBeNull();
    const download = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Download',
    );
    expect(download?.getAttribute('title')).toBe(
      'Download artifact_test_节点创建报告.pptx',
    );

    const open = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Open',
    );
    act(() => open?.click());
    expect(onOpenRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'artifact',
        title: 'artifact_test_节点创建报告.pptx',
        artifact: workspaceArtifact,
      }),
    );

    act(() => root.unmount());
  });

  // 【補足】成果物名には省略表示（…）用の CSS クラス（styles.artifactTitle）を付けるが、
  // スケジュールタスクのタイトルには付けず全文表示すること。CSS Modules のクラス名で判定している。
  it('ellipsizes artifact names without clamping scheduled-task titles', () => {
    const taskTitle =
      'Daily dependency audit and summary post for the platform team';
    const artifact = {
      id: 'artifact-1',
      kind: 'file',
      storage: 'workspace',
      status: 'available',
      title: 'Quarterly report',
      workspacePath: 'reports/summary.html',
    } as DaemonSessionArtifact;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <I18nProvider language="en">
          <TurnOutputs
            turnId="turn-titles"
            changes={[]}
            artifacts={[artifact]}
            scheduledTasks={[
              {
                id: 'task-1',
                toolCallId: 'task-call',
                title: taskTitle,
                cron: '0 9 * * *',
                prompt: 'audit',
                recurring: true,
                durable: true,
              },
            ]}
            onReviewChanges={() => {}}
            onOpenArtifact={() => {}}
            onOpenScheduledTask={() => {}}
          />
        </I18nProvider>,
      );
    });

    const nodes = [...container.querySelectorAll('div')];
    const artifactTitle = nodes.find(
      (node) => node.textContent === 'summary.html',
    );
    const scheduledTitle = nodes.find((node) => node.textContent === taskTitle);
    expect(artifactTitle?.className.split(/\s+/)).toEqual(
      expect.arrayContaining([styles.title, styles.artifactTitle]),
    );
    expect(scheduledTitle?.className.split(/\s+/)).toContain(styles.title);
    expect(scheduledTitle?.className.split(/\s+/)).not.toContain(
      styles.artifactTitle,
    );

    act(() => root.unmount());
  });
});

describe('host artifact visibility', () => {
  // 【補足】ホストの filterArtifact で非表示にした成果物を除いてから件数を数えること（6 件中 4 件表示対象 → 3 件 + 「1 more」）。
  // filterArtifact には turnId / sourceSessionId の文脈が渡ること、フィルターを差し替えると表示が更新されること、
  // 元の配列を変更しないこと（Object.freeze で凍結し、structuredClone のコピーと比較）を確認する。
  it('filters before counting and updates without mutating the source artifacts', () => {
    const artifacts = Array.from({ length: 6 }, (_, i) => ({
      id: `a${i}`,
      title: `Report ${i}`,
      kind: 'file',
      storage: 'workspace',
      status: 'available',
      workspacePath: `/primary/report-${i}.txt`,
    })) as DaemonSessionArtifact[];
    const originalArtifacts = structuredClone(artifacts);
    artifacts.forEach(Object.freeze);
    Object.freeze(artifacts);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const filterArtifact = vi.fn(
      (artifact: DaemonSessionArtifact) => Number(artifact.id.slice(1)) >= 2,
    );
    const render = (filter = filterArtifact) =>
      act(() =>
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{ filterArtifact: filter }}>
              <TurnOutputs
                turnId="turn-1"
                sourceSessionId="session-1"
                changes={[]}
                artifacts={artifacts}
                scheduledTasks={[]}
                onReviewChanges={() => {}}
                onOpenArtifact={() => {}}
                onOpenScheduledTask={() => {}}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        ),
      );
    render();
    expect(container.textContent).not.toContain('report-0.txt');
    expect(container.textContent).toContain('report-2.txt');
    expect(container.textContent).not.toContain('report-5.txt');
    expect(filterArtifact).toHaveBeenCalledWith(artifacts[0], {
      turnId: 'turn-1',
      sourceSessionId: 'session-1',
    });
    const more = Array.from(container.querySelectorAll('button')).find(
      (button) => /1.*more|more.*1/i.test(button.textContent ?? ''),
    );
    expect(more).toBeDefined();
    act(() => more?.click());
    expect(container.textContent).toContain('report-5.txt');
    render(vi.fn(() => false));
    expect(container.textContent).toBe('');
    render();
    expect(container.textContent).toContain('report-2.txt');
    expect(artifacts).toEqual(originalArtifacts);
    act(() => root.unmount());
  });

  // 【補足】WorkspaceRuntime のコンテキストが無い環境（埋め込み先などで Provider が無い場合）でも例外を出さずに成果物を描画できること。
  // try/finally で、テスト失敗時もモックのフラグを元に戻す。
  it('renders artifacts safely when no WorkspaceRuntimeContext provider is mounted', () => {
    workspaceRuntimeMock.enabled = false;
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      act(() =>
        root.render(
          <I18nProvider language="en">
            <TurnOutputs
              turnId="turn-managed"
              workspaceCwd="/managed"
              changes={[]}
              artifacts={[
                {
                  id: 'managed-art',
                  title: 'managed-report.md',
                  kind: 'document',
                  storage: 'workspace',
                  workspacePath: 'docs/managed-report.md',
                  status: 'available',
                  source: 'tool',
                  retention: 'restorable',
                  clientRetained: false,
                  createdAt: '2026-11-28T00:00:00.000Z',
                  updatedAt: '2026-11-28T00:00:00.000Z',
                },
              ]}
              scheduledTasks={[]}
              onReviewChanges={() => {}}
              onOpenArtifact={() => {}}
              onOpenScheduledTask={() => {}}
            />
          </I18nProvider>,
        ),
      );
      expect(container.textContent).toContain('managed-report.md');
    } finally {
      workspaceRuntimeMock.enabled = true;
      act(() => root.unmount());
    }
  });
});
