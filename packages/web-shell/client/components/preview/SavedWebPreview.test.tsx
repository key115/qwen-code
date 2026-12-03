// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DaemonHttpError,
  type DaemonSessionArtifact,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { SavedWebPreview } from './SavedWebPreview';

// 【補足】このファイルの役割: SavedWebPreview.tsx（保存済み Web プレビューのスナップショットを
// デーモンから読み込み、サンドボックス化した iframe で表示するコンポーネント）のテスト。
// 検証の柱:
// 1. 成果物を「元のセッション」から読み、版を切り替えたときに古いリクエストを中断（AbortSignal）して
//    古い応答が新しい版の表示を上書きしないこと（競合状態 race condition の防止）
// 2. スナップショットが失われた（404 artifact_snapshot_unavailable）場合は再試行ボタンを出さないこと
// 3. 一時的な失敗（503・セッション未検出・タイムアウト）では「再試行」できること
// 4. 同じ HTML の再パースを避ける（メモ化）、再読み込みはサーバーに再問い合わせせずメモリから行うこと
// 冒頭の `// @vitest-environment jsdom` は、このファイルだけブラウザ相当の DOM 環境（jsdom）で動かす指定。

// 【補足】vi.hoisted() は vi.mock() より前（モジュール読み込み時）に評価される値を作るための仕組み。
// vi.mock のファクトリはファイル先頭へ巻き上げ（hoist）られるため、通常の const を参照できない。
// ここでは「デーモンクライアントの readSessionArtifactContent」をモック関数 readContent に差し替え、
// 各テストで応答（成功・失敗・保留）を自由に制御できるようにしている。
const { readContent, client } = vi.hoisted(() => {
  const readContent = vi.fn();
  return { readContent, client: { readSessionArtifactContent: readContent } };
});
// 【補足】Web Shell の React SDK フックをモックする。現在接続中のセッションは 'active-session'、
// クライアント ID は 'viewer' と固定し、「元セッションが現在のセッションか否か」で clientId の渡し方が
// 変わることを検証できるようにしている。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ client }),
  useConnection: () => ({ sessionId: 'active-session', clientId: 'viewer' }),
}));
// 【補足】React に「テスト環境で act() を使っている」と知らせるフラグ。未設定だと act 関連の警告が出る。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
// 【補足】テスト用の成果物メタデータを作るファクトリ。metadata.artifactType が
// 'web_preview_snapshot'（Web プレビューの保存版）であることがこのコンポーネントの前提。
const artifact = (id: string): DaemonSessionArtifact => ({
  id,
  title: 'Page',
  kind: 'html',
  storage: 'published',
  source: 'tool',
  status: 'available',
  retention: 'restorable',
  clientRetained: false,
  createdAt: '2026-09-07T00:00:00.000Z',
  updatedAt: '2026-09-07T00:00:00.000Z',
  metadata: { artifactType: 'web_preview_snapshot' },
});
// 【補足】描画する JSX を組み立てるヘルパー。既定では成果物の元セッションを 'original-session'
// （現在接続中の 'active-session' とは別）にしている。I18nProvider で英語の文言を使う。
function view(id: string, sourceSessionId = 'original-session') {
  return (
    <I18nProvider language="en">
      <SavedWebPreview
        artifact={artifact(id)}
        sourceSessionId={sourceSessionId}
      />
    </I18nProvider>
  );
}
// 【補足】各テスト後に React ルートをアンマウントし、DOM とモックの状態を初期化してテスト間の干渉を防ぐ。
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  readContent.mockReset();
  vi.restoreAllMocks();
});

describe('SavedWebPreview', () => {
  // 【補足】競合状態（race condition）の検証。手順:
  // 1. 1 回目の読み込み（版 'one'）は手動で resolve するまで保留する Promise を返す
  // 2. 版 'two' に切り替えると、1 回目の AbortSignal が中断済み（aborted）になること
  // 3. その後に 1 回目を遅れて完了させても、表示は 'Version two' のままであること
  // あわせて、元セッション 'original-session' から読む（別セッションなので clientId は undefined）こと、
  // 外側 iframe（CSP: default-src/frame-src 'none'）と内側 iframe がともに sandbox="allow-scripts" のみで、
  // 保存 HTML 内の <script> は内側 iframe の中でだけ動くことも確認している。
  it('reads the original session and cannot display a stale response in another version', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    let finishFirst!: (value: string) => void;
    readContent.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishFirst = resolve;
        }),
    );
    readContent.mockResolvedValueOnce(
      '<h1>Version two</h1><script>let count=0</script>',
    );
    await act(async () => {
      root.render(view('one'));
    });
    const firstSignal = readContent.mock.calls[0]![2].signal as AbortSignal;
    expect(readContent).toHaveBeenCalledWith('original-session', 'one', {
      clientId: undefined,
      signal: firstSignal,
    });
    await act(async () => {
      root.render(view('two'));
    });
    expect(firstSignal.aborted).toBe(true);
    await act(async () => {
      finishFirst('<h1>Version one</h1>');
    });
    const iframe = container.querySelector('iframe')!;
    const contentFrame = new DOMParser()
      .parseFromString(iframe.srcdoc, 'text/html')
      .querySelector('iframe')!;
    expect(contentFrame.srcdoc).toContain('Version two');
    expect(contentFrame.srcdoc).not.toContain('Version one');
    expect(contentFrame.srcdoc).toContain('<script>let count=0</script>');
    expect(contentFrame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.srcdoc).toContain("frame-src 'none'");
    expect(iframe.sandbox?.value ?? iframe.getAttribute('sandbox')).toBe(
      'allow-scripts',
    );
    expect(iframe.srcdoc).toContain("default-src 'none'");
    expect(iframe.srcdoc).toContain('font-src data:');
    expect(container.textContent).toContain('Saved version');
  });

  // 【補足】スナップショットが失われている（404 + artifact_snapshot_unavailable）場合、
  // エラー表示（role="alert"）だけを出し、iframe も再試行ボタンも出さないこと。
  // 代わりに現在の URL を読み込むようなフォールバックもしない（保存版と別物を見せないため）。
  it('shows an unavailable version without loading a current URL', async () => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    readContent.mockRejectedValue(
      new DaemonHttpError(
        404,
        { error: 'artifact_snapshot_unavailable' },
        'missing',
      ),
    );
    await act(async () => {
      root.render(view('missing'));
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'missing or has changed',
    );
    expect(container.querySelector('iframe')).toBeNull();
    expect(readContent).toHaveBeenCalledTimes(1);
    // A terminal unavailable verdict must not offer another attempt.
    // 「利用不可」は最終判定なので、再試行の手段を出してはならない。
    expect(container.querySelector('button')).toBeNull();
  });
  // 【補足】元セッションが現在接続中のセッションと同じなら clientId（'viewer'）を付けて読むこと、
  // および同じ props で再描画しても再取得・再パース（DOMParser.parseFromString）しないこと（useMemo 等によるメモ化）。
  // vi.spyOn は本物の実装を残したまま呼び出し回数を数えるスパイ（Mockito の spy に近い）。
  it('uses the active session identity locally and memoizes unchanged HTML', async () => {
    container = document.createElement('div');
    root = createRoot(container);
    readContent.mockResolvedValue('<h1>Local</h1>');
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString');
    await act(async () => root.render(view('local', 'active-session')));
    expect(readContent.mock.calls[0]![2].clientId).toBe('viewer');
    expect(parse).toHaveBeenCalledTimes(1);
    await act(async () => root.render(view('local', 'active-session')));
    expect(readContent).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  // 【補足】読み込み済みの状態で更新ボタンを押すと、iframe 要素は作り直される（中のスクリプト状態がリセットされる）が、
  // HTML はメモリ上のものを再利用し、サーバーへは再問い合わせしないこと。
  // 2 回目以降の読み込みは 503 を返すよう仕込んであり、もし再取得したらエラー表示になるのでそれで検出できる。
  it('refreshes loaded HTML from memory without another server read', async () => {
    container = document.createElement('div');
    root = createRoot(container);
    readContent
      .mockResolvedValueOnce('<h1>Version one</h1>')
      .mockRejectedValue(new DaemonHttpError(503, {}, 'busy'));
    await act(async () => root.render(view('one')));
    const originalFrame = container.querySelector('iframe')!;
    const originalDocument = originalFrame.srcdoc;
    await act(async () => container.querySelector('button')!.click());
    const refreshedFrame = container.querySelector('iframe')!;
    expect(refreshedFrame).not.toBe(originalFrame);
    expect(refreshedFrame.srcdoc).toBe(originalDocument);
    expect(refreshedFrame.srcdoc).toContain('Version one');
    expect(readContent).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  // 【補足】一時的な失敗（503 ビジー、セッション未検出の 404、通信タイムアウト等の一般エラー）では
  // 「Could not load」と「Try again」ボタンを表示し、押すと再取得して表示が回復すること。
  // 「missing or has changed」（最終的な利用不可）の文言と混同しないことも確認する。
  it.each([
    new DaemonHttpError(503, {}, 'busy'),
    new DaemonHttpError(
      404,
      { code: 'session_not_found' },
      'session unavailable',
    ),
    new Error('timeout'),
  ])('retries transient failures: %s', async (error) => {
    container = document.createElement('div');
    root = createRoot(container);
    readContent
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce('<h1>Recovered</h1>');
    await act(async () => root.render(view('recover')));
    expect(container.textContent).toContain('Could not load');
    expect(container.textContent).not.toContain('missing or has changed');
    const retry = container.querySelector('button')!;
    expect(retry.textContent).toBe('Try again');
    await act(async () => retry.click());
    expect(readContent).toHaveBeenCalledTimes(2);
    expect(container.querySelector('iframe')!.srcdoc).toContain('Recovered');
  });
});
