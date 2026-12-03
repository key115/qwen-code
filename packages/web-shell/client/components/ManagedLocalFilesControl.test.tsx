// @vitest-environment jsdom
import { act } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './managed/managed-agent-provider';

// 【補足】このファイルの役割: Managed モード用「ローカルファイル接続」ボタン
// （ManagedLocalFilesControl.tsx）の UI 振る舞いを jsdom 上で検証するテスト。
// 実際の接続処理を担う useManagedLocalFilesBridge フックはモック（bridge オブジェクト）に差し替え、
// 「status の phase に応じた表示」「ディレクトリ変更ボタンが connect({ forcePicker: true }) を呼ぶか」
// 「再選択失敗時のトースト」「アクセシビリティ属性（aria-label / aria-describedby / title）」を確認する。
// i18n は t(key) がキーをそのまま返すモックなので、画面上の文字列は翻訳キーそのもので検証する。
// 先頭行の `// @vitest-environment jsdom` は、このファイルだけブラウザ風 DOM 環境で実行する指定。

// 【補足】各テスト後に DOM を片付け、共有モック bridge の状態と呼び出し履歴を初期値へ戻す。
// bridge はモジュール全体で 1 つのオブジェクトを共有するため、戻さないと前のテストの phase が漏れる。
afterEach(() => {
  cleanup();
  bridge.status = { phase: 'idle', blocker: null };
  bridge.connect.mockClear();
  toastSpy.mockClear();
});

// 【補足】vi.hoisted() は vi.mock() の工場関数（factory）より先に評価される値を作る仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、通常の const を factory から参照すると
// 未初期化エラーになる。ここで作る bridge は useManagedLocalFilesBridge() の戻り値の代役で、
// テストごとに status を書き換えてコンポーネントの表示を切り替える。
// connect は「再選択失敗」を表す { kind: 'repick-failed' } か undefined を返す非同期関数として型付けしている。
const bridge = vi.hoisted(() => ({
  status: { phase: 'idle', blocker: null } as {
    phase: string;
    blocker: null;
    rootName?: string;
    toolCount?: number;
  },
  connect: vi.fn(
    async (): Promise<{ kind: 'repick-failed' } | undefined> => undefined,
  ),
  disconnect: vi.fn(async () => {}),
}));
const toastSpy = vi.hoisted(() => vi.fn());

// 【補足】モック構成:
// 1. 接続フックは上の bridge を返すだけにし、実際の HTTP/SSE 通信を発生させない。
// 2. i18n は翻訳キーをそのまま返す（文言変更でテストが壊れないようにするため）。
// 3. ToastHost は本物を残しつつ requestToast だけスパイに差し替え、トースト要求の引数を検証できるようにする。
vi.mock('../local-files/useManagedLocalFilesBridge', () => ({
  useManagedLocalFilesBridge: () => bridge,
}));
vi.mock('../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock('./ToastHost', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  requestToast: toastSpy,
}));

import { ManagedLocalFilesControl } from './ManagedLocalFilesControl';
import { WebShellPortalRootContext } from '../portalRoot';

// 【補足】テスト用の ManagedAgentProvider を作るヘルパー。withClientFiles=false なら clientFiles を
// 持たない＝「デプロイがクライアントファイル機能を公開していない」状態を表す。
// `as unknown as` は必要なプロパティだけ持つ不完全なオブジェクトを型チェックを迂回して渡すための
// 二段キャスト（Java の強制キャストに近いが、実行時チェックは一切ない）。
function provider(withClientFiles: boolean): ManagedAgentProvider {
  return {
    storageKey: 'test',
    clientFiles: withClientFiles
      ? {
          transport: () => ({
            baseUrl: 'http://test/api/agent/web-shell/v1',
            fetch: async () => new Response('{}', { status: 200 }),
          }),
        }
      : undefined,
  } as unknown as ManagedAgentProvider;
}

describe('ManagedLocalFilesControl', () => {
  // 【補足】クライアントファイル機能が無いデプロイでは、ボタン自体を描画しない（何も出ない）ことを確認する。
  // 使えない機能の入口を見せてユーザーを混乱させないための仕様。
  it('withholds the entry when the provider exposes no client files', () => {
    const { container } = render(
      <ManagedLocalFilesControl
        provider={provider(false)}
        sessionId="session-1"
        triggerClassName="trigger"
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  // 【補足】機能が使える場合は、aria-label が翻訳キー 'localFiles.trigger' のボタンが表示されることを確認する。
  it('renders the trigger when client files are available', () => {
    bridge.status = { phase: 'connected', blocker: null };
    render(
      <ManagedLocalFilesControl
        provider={provider(true)}
        sessionId="session-1"
        triggerClassName="trigger"
      />,
    );
    expect(screen.getByLabelText('localFiles.trigger')).toBeTruthy();
  });

  // 【補足】接続中にポップオーバーを開くと、接続先セッション名（sessionName）が表示され、
  // 「ディレクトリを変更」を押すと connect({ forcePicker: true })（保存済みハンドルを使わず必ず
  // フォルダ選択ダイアログを出す指定）が呼ばれることを確認する。
  it('names the bound session and offers change directory when connected', () => {
    bridge.status = {
      phase: 'connected',
      blocker: null,
      rootName: 'my-dir',
      toolCount: 1,
    };
    bridge.connect.mockClear();
    render(
      <ManagedLocalFilesControl
        provider={provider(true)}
        sessionId="session-1"
        triggerClassName="trigger"
        sessionName="My task"
      />,
    );
    fireEvent.click(screen.getByLabelText('localFiles.trigger'));
    expect(screen.getByText('My task')).toBeTruthy();
    fireEvent.click(screen.getByText('localFiles.changeDirectory'));
    expect(bridge.connect).toHaveBeenCalledWith({ forcePicker: true });
  });

  // 【補足】ディレクトリ再選択が失敗（connect が { kind: 'repick-failed' } を返す）したときだけ
  // エラートーストを出し、成功時（undefined）は何も出さないことを確認する。
  // act(async) で包むのは、クリック後の非同期 connect とその後の React 状態更新を待ち切るため。
  // 第 3 引数 null は「ポータルルート（Web Shell の DOM ルート）が無い」ことを表す。
  it('toasts when a forced re-pick fails, and stays silent otherwise', async () => {
    bridge.status = {
      phase: 'connected',
      blocker: null,
      rootName: 'my-dir',
      toolCount: 1,
    };
    render(
      <ManagedLocalFilesControl
        provider={provider(true)}
        sessionId="session-1"
        triggerClassName="trigger"
      />,
    );
    fireEvent.click(screen.getByLabelText('localFiles.trigger'));
    bridge.connect.mockResolvedValueOnce({ kind: 'repick-failed' });
    await act(async () => {
      fireEvent.click(screen.getByText('localFiles.changeDirectory'));
    });
    expect(toastSpy).toHaveBeenCalledWith(
      'error',
      'localFiles.changeDirectoryFailed',
      null,
    );
    toastSpy.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByText('localFiles.changeDirectory'));
    });
    expect(toastSpy).not.toHaveBeenCalled();
  });

  // 【補足】アクセシビリティ（a11y）の検証。ボタンのアクセシブル名（aria-label）は状態によらず固定にし、
  // 接続状態（ここでは failed）は aria-describedby が指す別要素の説明文として読み上げさせる。
  // 名前が状態で変わるとスクリーンリーダー利用者がボタンを見つけにくくなるため。
  // 失敗時は状態ドットが赤（bg-destructive クラス）になることも確認する。
  // （R3-4）は過去のレビュー指摘番号と思われる【推測】。
  it('exposes the state as an accessible description, name unchanged (R3-4)', () => {
    bridge.status = {
      phase: 'failed',
      blocker: null,
      rootName: 'my-dir',
      toolCount: 1,
    };
    render(
      <ManagedLocalFilesControl
        provider={provider(true)}
        sessionId="session-1"
        triggerClassName="trigger"
      />,
    );
    const trigger = screen.getByLabelText('localFiles.trigger');
    // The accessible name stays the stable trigger label…
    // アクセシブル名は常に固定のトリガーラベルのまま…
    expect(trigger.getAttribute('aria-label')).toBe('localFiles.trigger');
    // …while the state is reachable as a description for assistive tech.
    // …一方で状態は、支援技術（スクリーンリーダー等）向けの説明文として参照できる。
    const describedBy = trigger.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    const description = document.getElementById(describedBy!);
    expect(description?.textContent).toBe(
      'localFiles.trigger — localFiles.status.failed (my-dir)',
    );
    // The native title is the only affordance a mouse user sees on the dot.
    // マウス利用者が状態ドットについて得られる手がかりは、ネイティブの title（ホバー時のツールチップ）だけ。
    expect(trigger.getAttribute('title')).toBe(
      'localFiles.trigger — localFiles.status.failed (my-dir)',
    );
    expect(trigger.querySelector('.bg-destructive')).not.toBeNull();
  });

  // 【補足】Web Shell はホストページに埋め込まれる部品なので、トーストは自分のシェル（ポータルルート）内に
  // 出す必要がある。WebShellPortalRootContext で data-web-shell-root 要素を渡したとき、
  // requestToast の第 3 引数にその要素が渡ることを確認する。try/finally で後片付けを保証する。
  it('scopes its toasts to the portal root it is mounted under (F3)', async () => {
    const shellRoot = document.createElement('div');
    shellRoot.setAttribute('data-web-shell-root', '');
    document.body.appendChild(shellRoot);
    try {
      bridge.status = {
        phase: 'connected',
        blocker: null,
        rootName: 'my-dir',
        toolCount: 1,
      };
      render(
        <WebShellPortalRootContext.Provider value={shellRoot}>
          <ManagedLocalFilesControl
            provider={provider(true)}
            sessionId="session-1"
            triggerClassName="trigger"
          />
        </WebShellPortalRootContext.Provider>,
      );
      fireEvent.click(screen.getByLabelText('localFiles.trigger'));
      bridge.connect.mockResolvedValueOnce({ kind: 'repick-failed' });
      await act(async () => {
        fireEvent.click(screen.getByText('localFiles.changeDirectory'));
      });
      expect(toastSpy).toHaveBeenCalledWith(
        'error',
        'localFiles.changeDirectoryFailed',
        shellRoot,
      );
    } finally {
      shellRoot.remove();
    }
  });

  it('renders the muted dot while registering (a phase the hook emits)', () => {
    // The Managed hook never emits needs-gesture/reconnecting (no gesture
    // restore path), so the warning dot is pinned on the daemon side and in
    // the shared getLocalFilesDotClass table; here we pin a reachable phase.
    //
    // 日本語
    // Managed 版のフックは needs-gesture / reconnecting を発行しない（ユーザー操作による復元経路が無い）。
    // そのため警告色のドットはデーモン側のテストと共通の getLocalFilesDotClass 対応表で固定済みで、
    // ここでは実際に到達しうる phase（connecting = 登録処理中）でグレーのドットになることを固定する。
    bridge.status = {
      phase: 'connecting',
      blocker: null,
    };
    render(
      <ManagedLocalFilesControl
        provider={provider(true)}
        sessionId="session-1"
        triggerClassName="trigger"
      />,
    );
    const trigger = screen.getByLabelText('localFiles.trigger');
    const dot = trigger.querySelector('span[aria-hidden="true"]');
    expect(dot?.className).toContain('bg-muted-foreground');
  });

  // 【補足】sessionName を渡さない場合、ポップオーバーに「セッション」行を出さないことを確認する。
  it('omits the session row when no name is passed', () => {
    bridge.status = {
      phase: 'connected',
      blocker: null,
      rootName: 'my-dir',
      toolCount: 1,
    };
    render(
      <ManagedLocalFilesControl
        provider={provider(true)}
        sessionId="session-1"
        triggerClassName="trigger"
      />,
    );
    fireEvent.click(screen.getByLabelText('localFiles.trigger'));
    expect(screen.queryByText('localFiles.session')).toBeNull();
  });
});
