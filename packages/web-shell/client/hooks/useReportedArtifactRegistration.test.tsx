// @vitest-environment jsdom
// 【補足】このファイルの役割: useReportedArtifactRegistration.ts のテスト。
// - collectReportedArtifacts(): トランスクリプトのブロック列から「スラッシュコマンド（/export 等）が書き込んだと
//   報告したファイル」を抽出する純粋関数。不正な報告（パス・トラバーサルや絶対パス、モデルが書いたメタデータ等）を
//   安全に除外できるかを検証する。
// - useReportedArtifactRegistration(): 抽出結果をセッションの成果物（artifact）ストアへ 1 回だけ登録するフック。
//   StrictMode での二重実行、他クライアントとの競合（403）、セッション離脱後の結果破棄、再接続時の再試行、
//   エラートーストの言語・表示先（portal root）などを検証する。
// トランスクリプト購読の間引き（throttle）は useReportedArtifactRegistration.throttle.test.tsx で別途テストしている。
import { act, StrictMode } from 'react';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { requestToast } from '../components/ToastHost';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectReportedArtifacts,
  useReportedArtifactRegistration,
} from './useReportedArtifactRegistration';
import type {
  DaemonSessionArtifactInput,
  DaemonSessionArtifact,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】sdk はモックの共有状態（vi.hoisted() で vi.mock より先に初期化される）。
// - owner: セッション所有者の世代番号。増やすと「ユーザーが別セッションへ移った」ことを表す。
// - registered / hydrated: フックへ渡す「登録済み成果物一覧」と「カタログ読み込み完了フラグ」。
// - blocks: 間引き購読フックのモックが返すトランスクリプトのブロック列。
// - addArtifact: 登録 API、refresh: カタログ再取得。

const sdk = vi.hoisted(() => ({
  owner: 0,
  registered: [] as DaemonSessionArtifact[],
  hydrated: true,
  blocks: [] as unknown[],
  addArtifact: vi.fn(),
  refresh: vi.fn(),
  guard: { capture: vi.fn() },
  connection: {
    status: 'connected',
    catchingUp: false,
    sessionId: 'session-a',
    capabilities: { features: ['session_artifacts'] },
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => ({ addArtifact: sdk.addArtifact }),
  useConnection: () => sdk.connection,
  useDaemonSessionOwnerGuard: () => sdk.guard,
}));

// 【補足】トランスクリプト購読（requestAnimationFrame で間引く実装）を差し替え、sdk.blocks を直接返す。
// これでフレーム待ちなしに、描画するだけでブロック列の変化をフックへ渡せる。
vi.mock('./useAnimationFrameTranscriptBlocks', () => ({
  useAnimationFrameTranscriptSnapshot: () => ({ blocks: sdk.blocks }),
}));

// 【補足】エラートースト表示関数をモック化し、呼ばれた引数（種別・文言・表示先）を検証できるようにする。
vi.mock('../components/ToastHost', () => ({ requestToast: vi.fn() }));

// 【補足】/export コマンドが報告する典型的な成果物記述子（ワークスペース内の Markdown ファイル）。
const exportedArtifact: DaemonSessionArtifactInput = {
  kind: 'file',
  storage: 'workspace',
  title: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
  workspacePath: 'qwen-code-export-2026-01-01T00-00-00-000Z.md',
  mimeType: 'text/markdown; charset=utf-8',
  sizeBytes: 42,
};

// 【補足】指定種別（kind）のトランスクリプトブロックを作るヘルパー。meta にスラッシュコマンド由来の印
// （source: 'slash_command'）と報告内容（sessionArtifacts）を付ける。reported は不正値も渡せるよう unknown。
function transcriptBlock(
  kind: DaemonTranscriptBlock['kind'],
  reported: unknown,
): DaemonTranscriptBlock {
  return {
    id: `block-${kind}`,
    kind,
    text: 'Session exported to markdown',
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    meta: { source: 'slash_command', sessionArtifacts: reported },
  } as unknown as DaemonTranscriptBlock;
}

let root: Root;
let container: HTMLDivElement;

function Host() {
  useReportedArtifactRegistration(sdk.registered, sdk.hydrated, sdk.refresh);
  return null;
}

// 【補足】英語の I18nProvider で包んで描画する。トースト文言を英語で検証するため。
async function render() {
  await act(async () => {
    root.render(
      <I18nProvider language="en">
        <Host />
      </I18nProvider>,
    );
  });
}

// 【補足】各テスト前に接続状態・所有者・モックを既定値（接続済み、成果物機能あり、登録成功）へ戻す。
beforeEach(() => {
  sdk.owner = 0;
  sdk.registered = [];
  sdk.hydrated = true;
  sdk.blocks = [];
  sdk.connection.capabilities.features = ['session_artifacts'];
  sdk.connection.status = 'connected';
  sdk.connection.catchingUp = false;
  sdk.connection.sessionId = 'session-a';
  sdk.guard.capture.mockImplementation(() => {
    const owner = sdk.owner;
    return { isCurrent: () => owner === sdk.owner };
  });
  sdk.refresh.mockReset().mockResolvedValue(undefined);
  vi.mocked(requestToast).mockClear();
  sdk.addArtifact.mockReset();
  sdk.addArtifact.mockImplementation(async () => ({}));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('collectReportedArtifacts', () => {
  // 【補足】正常系: アシスタントブロックが報告した記述子がそのまま抽出されること。
  it('reads the descriptors an assistant block reports', () => {
    expect(
      collectReportedArtifacts([
        transcriptBlock('assistant', [exportedArtifact]),
      ]),
    ).toEqual([exportedArtifact]);
  });

  // 【補足】アシスタント以外（ツールブロック）に同じキーがあっても読まないこと。
  it('ignores blocks that cannot carry message metadata', () => {
    // Only text blocks keep raw `_meta`; a tool block reporting the same key
    // must not be read as if it were the command result.
    // （日本語）生の `_meta` を保持するのはテキストブロックだけ。同じキーを報告するツールブロックを
    // コマンドの結果であるかのように読んではならない。
    expect(
      collectReportedArtifacts([transcriptBlock('tool', [exportedArtifact])]),
    ).toEqual([]);
  });

  // 【補足】ストアが拒否するような不正エントリ（位置情報なし、workspacePath なし、workspacePath と url の両方、
  // タイトルなし、オブジェクトでない値など）は個別に捨て、正しいエントリだけを残すこと。
  // 1 件の不正で全体を失敗させないための仕様。
  it('drops entries the store would reject instead of failing the batch', () => {
    const reported = [
      exportedArtifact,
      { title: 'no locator' },
      { ...exportedArtifact, workspacePath: undefined },
      {
        ...exportedArtifact,
        workspacePath: 'a.md',
        url: 'https://example.com/a.md',
      },
      // Three defects at once (reserved storage, no workspacePath, a url):
      // it trips multiple guards, so it cannot pin any one of them — the
      // single-defect fixtures live in adapters/reported-artifacts.test.ts.
      // （日本語）欠陥が 3 つ同時にある（予約済みの storage、workspacePath なし、url あり）。
      // 複数のガードに引っかかるので、どれか 1 つのガードを特定して検証することはできない。
      // 欠陥 1 つずつのテストデータは adapters/reported-artifacts.test.ts にある。
      {
        ...exportedArtifact,
        storage: 'published',
        workspacePath: undefined,
        url: 'https://example.com/a.html',
      },
      { ...exportedArtifact, title: undefined },
      'not an object',
    ];

    expect(
      collectReportedArtifacts([transcriptBlock('assistant', reported)]),
    ).toEqual([exportedArtifact]);
  });

  // 【補足】セキュリティ上の確認: (1) meta.source='slash_command' の印が無いメタデータ（モデルが書いた可能性がある）
  // は無視する。(2) 外部 URL やワークスペース外を指すパス（../secret.html）は登録しない。
  // モデルの出力を経由して任意のファイルや URL を成果物として登録させられないようにするため。
  it('ignores model-authored metadata and non-workspace locators', () => {
    const block = transcriptBlock('assistant', [exportedArtifact]);
    expect(
      collectReportedArtifacts([
        {
          ...block,
          meta: { sessionArtifacts: [exportedArtifact] },
        } as DaemonTranscriptBlock,
      ]),
    ).toEqual([]);
    expect(
      collectReportedArtifacts([
        transcriptBlock('assistant', [
          {
            ...exportedArtifact,
            storage: 'external_url',
            workspacePath: undefined,
            url: 'https://example.com/a.html',
          },
          { ...exportedArtifact, workspacePath: '../secret.html' },
        ]),
      ]),
    ).toEqual([]);
  });

  // 【補足】POSIX ではバックスラッシュもファイル名に使える文字なので、トラバーサルでない限り受け入れること
  // （'reports\\archive/export.md' は 'reports\archive' というディレクトリ名）。
  it('accepts POSIX directory names containing a literal backslash', () => {
    const artifact = {
      ...exportedArtifact,
      workspacePath: 'reports\\archive/export.md',
    };
    expect(
      collectReportedArtifacts([transcriptBlock('assistant', [artifact])]),
    ).toEqual([artifact]);
  });

  // 【補足】ワークスペース外を指すパスをすべて拒否すること。親ディレクトリ参照（POSIX 区切り・Windows 区切り・混在）、
  // 絶対パス、UNC パス（\\server\share）、ドライブレター付きの絶対/相対パス（C:\, C:）を網羅している。
  it.each([
    '../secret.md',
    '..\\secret.md',
    'reports/..\\secret.md',
    '/secret.md',
    '\\\\server\\share\\secret.md',
    'C:\\secret.md',
    'C:secret.md',
  ])('rejects absolute paths and traversal: %s', (workspacePath) => {
    expect(
      collectReportedArtifacts([
        transcriptBlock('assistant', [{ ...exportedArtifact, workspacePath }]),
      ]),
    ).toEqual([]);
  });

  // 【補足】sessionArtifacts が配列でない（文字列）など壊れた値でも例外を投げず空配列を返すこと。
  it('leaves a malformed payload alone rather than throwing', () => {
    expect(
      collectReportedArtifacts([transcriptBlock('assistant', 'nope')]),
    ).toEqual([]);
  });
});

describe('useReportedArtifactRegistration', () => {
  // 【補足】React の StrictMode は開発時に effect を「実行→破棄→再実行」と 2 回走らせる。
  // 試行済みパスの記録（useRef）により、それでも addArtifact が 1 回しか呼ばれないこと。
  it('does not submit twice when StrictMode replays effects', async () => {
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    await act(async () =>
      root.render(
        <StrictMode>
          <Host />
        </StrictMode>,
      ),
    );
    expect(sdk.addArtifact).toHaveBeenCalledTimes(1);
  });

  // 【補足】2 つの Host（2 つのブラウザクライアント相当）が同時に同じファイルを登録しようとし、
  // 2 回目が 403 session_artifact_forbidden（他クライアントが既に登録済み）で失敗するケース。
  // 失敗トーストは出さず、カタログの再取得（refresh）が 1 回だけ行われること。
  it('refreshes the catalog after another client wins concurrent registration', async () => {
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    sdk.addArtifact
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        new DaemonHttpError(
          403,
          { code: 'session_artifact_forbidden' },
          'owned by another client',
        ),
      );
    sdk.refresh.mockResolvedValue([{ ...exportedArtifact, id: 'existing' }]);
    await act(async () =>
      root.render(
        <>
          <Host />
          <Host />
        </>,
      ),
    );
    expect(sdk.addArtifact).toHaveBeenCalledTimes(2);
    expect(sdk.refresh).toHaveBeenCalledTimes(1);
    expect(requestToast).not.toHaveBeenCalled();
  });

  // 【補足】競合の 403 は「既に登録済み」の意味なので、再取得の結果がどうであれ失敗トーストを出さないこと。
  it('treats a cross-client conflict as already registered, without a failure toast', async () => {
    // The daemon raises the upsert 403 only after resolving an existing
    // artifact for the path, so the outcome does not depend on whether the
    // resync comes back with the catalog.
    // （日本語）デーモンが upsert の 403 を返すのは、このパスの既存成果物を解決できた後だけ。
    // したがって結果は、再同期でカタログが返ってくるかどうかに左右されない。
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    sdk.addArtifact.mockRejectedValue(
      new DaemonHttpError(
        403,
        { code: 'session_artifact_forbidden' },
        'conflict',
      ),
    );
    sdk.refresh.mockResolvedValue(undefined);
    await render();
    expect(sdk.refresh).toHaveBeenCalledTimes(1);
    expect(requestToast).not.toHaveBeenCalled();
  });

  // 【補足】競合以外の 403（workspace_untrusted: 信頼されていないワークスペース）は本当の失敗なので、
  // 再取得はせず、現在の表示言語（ここでは簡体中文 zh-CN）でエラートーストを出すこと。
  // 第 3 引数 null は portal root（表示先）が未設定であることを表す。
  it('reports unrelated permission errors in the active language', async () => {
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    sdk.addArtifact.mockRejectedValue(
      new DaemonHttpError(
        403,
        { code: 'workspace_untrusted', error: 'Access denied' },
        'Forbidden',
      ),
    );
    await act(async () =>
      root.render(
        <I18nProvider language="zh-CN">
          <Host />
        </I18nProvider>,
      ),
    );
    expect(sdk.refresh).not.toHaveBeenCalled();
    expect(requestToast).toHaveBeenCalledWith(
      'error',
      '无法添加导出文件：Access denied',
      null,
    );
  });

  // 【補足】競合で始めた再取得が、ユーザーのセッション離脱（owner++）後に完了しても何も表示しないこと。
  it('ignores a conflict refresh completed after leaving the session', async () => {
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    sdk.addArtifact.mockRejectedValue(
      new DaemonHttpError(
        403,
        { code: 'session_artifact_forbidden' },
        'conflict',
      ),
    );
    let complete!: (value: undefined) => void;
    sdk.refresh.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await render();
    sdk.owner++;
    await act(async () => complete(undefined));
    expect(requestToast).not.toHaveBeenCalled();
  });

  // 【補足】登録リクエストの送信中にセッションを離れ、その後に失敗が返ってきた場合、
  // もう見ていないセッションについてのトーストを出さず、再取得もしないこと。
  it('stays silent when a registration fails after the session was left', async () => {
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    let rejectRegistration!: (error: unknown) => void;
    sdk.addArtifact.mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectRegistration = reject;
        }),
    );
    await render();
    expect(sdk.addArtifact).toHaveBeenCalledTimes(1);

    // The user leaves the session while the addArtifact POST is in flight;
    // the catch handler's owner guard is the only thing suppressing a toast
    // about a session the user is no longer looking at.
    // （日本語）addArtifact の POST が処理中の間にユーザーがセッションを離れる。
    // もう見ていないセッションについてのトーストを抑止しているのは、catch ハンドラ内の所有者ガードだけである。
    sdk.owner += 1;
    await act(async () => {
      rejectRegistration(new Error('daemon exploded'));
    });

    expect(requestToast).not.toHaveBeenCalled();
    expect(sdk.refresh).not.toHaveBeenCalled();
  });

  // 【補足】同じ報告を含むブロック列が（新しい配列として）再び届いても、同じファイルを二重登録しないこと。
  it('registers every reported file exactly once', async () => {
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    await render();

    expect(sdk.addArtifact).toHaveBeenCalledTimes(1);
    expect(sdk.addArtifact).toHaveBeenCalledWith(exportedArtifact);

    // The transcript hands back a fresh array on every daemon event, so the
    // effect re-runs; the same file must not be registered again.
    // （日本語）トランスクリプトはデーモンのイベントのたびに新しい配列を返すので effect が再実行されるが、
    // 同じファイルを再登録してはならない。
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    await render();

    expect(sdk.addArtifact).toHaveBeenCalledTimes(1);
  });

  // 【補足】セッション ID が変わったら試行済み記録がリセットされ、同じパスでも新セッションで登録し直すこと。
  it('registers again for a file first seen in another session', async () => {
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    await render();
    sdk.connection.sessionId = 'session-b';
    await render();

    expect(sdk.addArtifact).toHaveBeenCalledTimes(2);
  });

  // 【補足】カタログ未読み込み（hydrated=false）の間は登録しない。読み込み後、他クライアントが既に登録済みなら
  // 登録しない。先走って登録すると他クライアントの成果物を横取りしてしまうため。
  it('waits for the catalog and skips files already registered by another client', async () => {
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    sdk.hydrated = false;
    await render();
    expect(sdk.addArtifact).not.toHaveBeenCalled();
    sdk.registered = [
      {
        ...exportedArtifact,
        id: 'existing',
        clientId: 'another-client',
      } as DaemonSessionArtifact,
    ];
    sdk.hydrated = true;
    await render();
    expect(sdk.addArtifact).not.toHaveBeenCalled();
  });

  // 【補足】登録失敗時はトーストを出し、切断→再接続で試行済み記録がリセットされて再試行されること（計 2 回）。
  it('retries a failed registration after reconnecting', async () => {
    sdk.addArtifact.mockRejectedValueOnce(new Error('offline'));
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    await render();
    sdk.connection.status = 'disconnected';
    await render();
    sdk.connection.status = 'connected';
    await render();
    expect(sdk.addArtifact).toHaveBeenCalledTimes(2);
    expect(requestToast).toHaveBeenCalledWith(
      'error',
      'Could not add exported artifact: offline',
      null,
    );
  });

  // 【補足】失敗トーストの表示先として、このシェルの portal root（WebShellPortalRootContext の値）を渡すこと。
  // （F1 はレビュー指摘の番号と思われる【推測】）
  it('scopes the failure toast to the shell portal root (F1)', async () => {
    // An unscoped dispatch is dropped when a host page mounts several shells
    // and nothing holds focus; the hook must pass its own shell root.
    // （日本語）ホストページが複数のシェルをマウントしていてどれにもフォーカスが無いと、表示先を指定しない通知は
    // 捨てられる。フックは自分のシェルのルートを渡さなければならない。
    const shellRoot = document.createElement('div');
    shellRoot.setAttribute('data-web-shell-root', '');
    document.body.append(shellRoot);
    try {
      sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
      sdk.addArtifact.mockRejectedValue(new Error('offline'));
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={shellRoot}>
              <Host />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
      expect(requestToast).toHaveBeenCalledWith(
        'error',
        'Could not add exported artifact: offline',
        shellRoot,
      );
    } finally {
      shellRoot.remove();
    }
  });

  // 【補足】portal root はマウント時に一度だけ取得するのではなく、描画のたびに読み直すこと。
  // 1 回目の失敗は表示先 null、再接続後の再試行は後から現れた shellRoot を表示先にすること。
  it('re-reads a portal root that appears after mount (F1)', async () => {
    // The scope must be read per render, not captured once at mount: a host
    // can mount the shell tree before its portal-root provider resolves.
    // （日本語）表示先はマウント時に一度だけ捕捉するのではなく、描画ごとに読み取らなければならない。
    // ホストは portal root のプロバイダが確定する前にシェルのツリーをマウントすることがあるため。
    const shellRoot = document.createElement('div');
    shellRoot.setAttribute('data-web-shell-root', '');
    document.body.append(shellRoot);
    try {
      sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
      sdk.addArtifact.mockRejectedValue(new Error('offline'));
      await render();
      expect(requestToast).toHaveBeenCalledWith(
        'error',
        'Could not add exported artifact: offline',
        null,
      );
      // A reconnect resets the per-path attempt latch, so the retry fails
      // again — now under a provider that appeared after the first render.
      // （日本語）再接続でパスごとの試行済み記録（latch）がリセットされるので、再試行がもう一度失敗する。
      // 今度は初回描画の後に現れたプロバイダの下で。
      sdk.connection.status = 'disconnected';
      await render();
      sdk.connection.status = 'connected';
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <WebShellPortalRootContext.Provider value={shellRoot}>
              <Host />
            </WebShellPortalRootContext.Provider>
          </I18nProvider>,
        );
      });
      expect(requestToast).toHaveBeenLastCalledWith(
        'error',
        'Could not add exported artifact: offline',
        shellRoot,
      );
    } finally {
      shellRoot.remove();
    }
  });

  // 【補足】デーモンが 'session_artifacts' 機能を持たない場合は何もしないこと。
  it('stays out of the way without the artifact capability', async () => {
    sdk.connection.capabilities.features = [];
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    await render();

    expect(sdk.addArtifact).not.toHaveBeenCalled();
  });

  // 【補足】再接続直後の過去イベント再生（catch-up）中は登録しないこと。再生中の古いブロックで誤登録しないため。
  it('waits for the transcript catch-up to finish', async () => {
    sdk.connection.catchingUp = true;
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    await render();

    expect(sdk.addArtifact).not.toHaveBeenCalled();
  });

  // 【補足】所有者ガードが常に「現在のセッションではない」を返す状態では登録しないこと。
  it('does not register against a session the client has left', async () => {
    sdk.blocks = [transcriptBlock('assistant', [exportedArtifact])];
    sdk.guard.capture.mockImplementation(() => ({
      isCurrent: () => false,
    }));
    await render();

    expect(sdk.addArtifact).not.toHaveBeenCalled();
  });
});
