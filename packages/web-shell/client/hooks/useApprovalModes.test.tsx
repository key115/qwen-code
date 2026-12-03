// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DaemonWorkspaceSettingsStatus } from '@qwen-code/sdk/daemon';
import type { WebShellApprovalMode } from '../utils/planMode';

// 【補足】このファイルの役割: ./useApprovalModes.ts（入力欄で選べる承認モード approval mode の一覧を決めるフック）のテスト。
// ワークスペース設定 ui.allowedApprovalModes をデーモンから読み、その許可リストに従う。重要なのは
// 「対象ワークスペースだけを読む」「読み込み失敗時に制限を外して全モードを出さない（fail closed）」
// 「古い応答や別クライアントの結果を混ぜない」こと。
//
// 【補足】SDK の偽物が使う可変の状態。settings はワークスペース設定取得のモック、workspaceByCwd は
// cwd（作業ディレクトリ）からワークスペース用クライアントを得るモック、capabilities.features はデーモンが
// 対応する機能、status は接続状態、version は設定変更イベントのたびに増える番号。
const mocks = vi.hoisted(() => {
  const settings = vi.fn<() => Promise<DaemonWorkspaceSettingsStatus>>();
  const workspaceByCwd = vi.fn(() => ({ workspaceSettings: settings }));
  return {
    settings,
    workspaceByCwd,
    client: { workspaceByCwd },
    capabilities: { features: [] as string[] },
    status: 'connected',
    version: 0,
  };
});
// 【補足】フックが使う SDK を差し替える。DAEMON_APPROVAL_MODES は全モードの一覧。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES: ['plan', 'default', 'auto-edit', 'auto', 'yolo'],
  useWorkspace: () => ({
    client: mocks.client,
    capabilities: mocks.capabilities,
    status: mocks.status,
  }),
  useWorkspaceEventSignals: () => ({ settingsVersion: mocks.version }),
}));
// 【補足】vi.mock の設定後に対象モジュールを読み込むため、動的 import（トップレベル await）を使っている。
const { useApprovalModes } = await import('./useApprovalModes');

let root: Root;
let container: HTMLDivElement;
// 【補足】設定 ui.allowedApprovalModes の実効値（effective）が modes であるデーモン応答を作る。
function status(modes: string[]): DaemonWorkspaceSettingsStatus {
  return {
    v: 1,
    settings: [
      {
        key: 'ui.allowedApprovalModes',
        type: 'array',
        label: 'Modes',
        category: 'UI',
        requiresRestart: false,
        default: [],
        values: { effective: modes },
      },
    ],
  };
}
// 【補足】フックの戻り値をカンマ区切りで表示するだけのコンポーネント。テストは container.textContent で結果を確認する。
// render() はそれを act の中で描画し、flush() は保留中の Promise（設定取得）を 1 段解決させる。
function Probe({
  cwd,
  allowed,
}: {
  cwd?: string;
  allowed?: readonly WebShellApprovalMode[];
}) {
  return <span>{useApprovalModes(cwd, allowed).join(',')}</span>;
}
function render(cwd?: string, allowed?: readonly WebShellApprovalMode[]) {
  act(() => root.render(<Probe cwd={cwd} allowed={allowed} />));
}
async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}
// 【補足】各テストの初期状態: 接続済み、ワークスペース設定の取得に対応、設定値は ['default']。
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.settings.mockReset().mockResolvedValue(status(['default']));
  mocks.workspaceByCwd.mockClear();
  mocks.client = { workspaceByCwd: mocks.workspaceByCwd };
  mocks.capabilities = {
    features: ['workspace_qualified_rest_core', 'workspace_settings'],
  };
  mocks.status = 'connected';
  mocks.version = 0;
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

// 【補足】指定した cwd のワークスペースだけを読む。cwd が変わった直後は前の結果を使わず、読み込み中は
// 既定の一覧（plan 以外の全モード）を表示し、読み込み後にそのワークスペースの値に切り替わる。
it('reads only the requested workspace and clears choices when its target changes', async () => {
  mocks.settings.mockResolvedValueOnce(status(['auto']));
  render('/secondary');
  await flush();
  expect(mocks.workspaceByCwd).toHaveBeenCalledWith('/secondary');
  expect(container.textContent).toBe('auto');
  render('/third');
  expect(container.textContent).toBe('default,auto-edit,auto,yolo');
  await flush();
  expect(mocks.workspaceByCwd).toHaveBeenLastCalledWith('/third');
  expect(container.textContent).toBe('default');
});

// 【補足】ホストアプリが allowed を明示した場合は、空配列も含めてそれをそのまま使い、設定は読まない。
it('honors host overrides including empty lists without reading settings', async () => {
  render('/secondary', ['auto']);
  expect(container.textContent).toBe('auto');
  render('/secondary', []);
  expect(container.textContent).toBe('');
  expect(mocks.workspaceByCwd).not.toHaveBeenCalled();
  render('/secondary');
  await flush();
  expect(container.textContent).toBe('default');
});

// 【補足】設定変更イベント（settingsVersion の増加）で再読み込みする。
it('reloads after a settings event', async () => {
  render('/secondary');
  await flush();
  mocks.settings.mockResolvedValueOnce(status(['auto']));
  mocks.version++;
  render('/secondary');
  await flush();
  expect(container.textContent).toBe('auto');
  expect(mocks.settings).toHaveBeenCalledTimes(2);
});

// 【補足】前のワークスペース（/old）の応答が遅れて届いても、現在のワークスペースの結果を上書きしない。
it('ignores a late response from the previous workspace', async () => {
  let resolveOld!: (value: DaemonWorkspaceSettingsStatus) => void;
  mocks.settings.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveOld = resolve;
    }),
  );
  render('/old');
  mocks.settings.mockResolvedValueOnce(status(['auto']));
  render('/secondary');
  await flush();
  await act(async () => {
    resolveOld(status(['yolo']));
  });
  expect(container.textContent).toBe('auto');
});

// 【補足】デーモンクライアントが変わった（再接続など）場合、同じパスでも前のクライアントの結果は流用しない。
it('does not reuse a prior daemon setting for the same path', async () => {
  render('/secondary');
  await flush();
  expect(container.textContent).toBe('default');
  mocks.client = { workspaceByCwd: mocks.workspaceByCwd };
  mocks.settings.mockRejectedValueOnce(new Error('unavailable'));
  render('/secondary');
  expect(container.textContent).toBe('default,auto-edit,auto,yolo');
  await flush();
  // The new client has no successful read to fall back on: fail closed
  // rather than revive the old client's list or offer every mode.
  // 新しいクライアントには、頼れる成功済みの読み込みが無い。古いクライアントの一覧を復活させたり、
  // 全モードを提示したりせず、安全側に倒して閉じる（fail closed: 空にする）。
  expect(container.textContent).toBe('');
});

// 【補足】cwd が無いときに「プライマリ（既定）ワークスペース」の設定を代わりに読むことはしない。
// 指定ワークスペースの取得が失敗しても、他のワークスペースにフォールバックせず空（選択肢なし）にする。
it('never reads primary settings for an absent workspace or failed scoped request', async () => {
  render();
  expect(mocks.workspaceByCwd).not.toHaveBeenCalled();
  mocks.settings.mockRejectedValueOnce(new Error('workspace unavailable'));
  render('/missing');
  await flush();
  expect(mocks.workspaceByCwd).toHaveBeenCalledOnce();
  expect(mocks.workspaceByCwd).toHaveBeenCalledWith('/missing');
  expect(container.textContent).toBe('');
});

// 【補足】読み込み失敗後、次の設定変更イベントで再試行する。
it('retries a failed read on the next settings event', async () => {
  mocks.settings.mockRejectedValueOnce(new Error('unavailable'));
  render('/secondary');
  await flush();
  expect(container.textContent).toBe('');
  mocks.version++;
  render('/secondary');
  await flush();
  expect(mocks.settings).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('default');
});

// 【補足】デーモンがワークスペース指定の設定 API（workspace_settings 等）に対応していなければ、読まずに既定の一覧を使う。
it('keeps the default list and skips the read when the daemon lacks the qualified settings route', async () => {
  mocks.capabilities = { features: [] };
  render('/secondary');
  await flush();
  expect(mocks.workspaceByCwd).not.toHaveBeenCalled();
  expect(container.textContent).toBe('default,auto-edit,auto,yolo');
});

// 【補足】読み込み失敗後、ワークスペースが再接続（connecting → connected）したら再試行する。
it('retries a failed read when the workspace reconnects', async () => {
  mocks.settings.mockRejectedValueOnce(new Error('unavailable'));
  render('/secondary');
  await flush();
  expect(container.textContent).toBe('');
  mocks.status = 'connecting';
  render('/secondary');
  await flush();
  // No doomed request while the workspace is still reconnecting.
  // ワークスペースが再接続中の間は、失敗が確実なリクエストを送らない。
  expect(mocks.settings).toHaveBeenCalledTimes(1);
  mocks.status = 'connected';
  render('/secondary');
  await flush();
  expect(mocks.settings).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('default');
});

// 【補足】一度成功した後の再読み込みが失敗した場合は、最後に成功した一覧（'auto'）を保持する。
it('keeps the last-known-good list when a reload fails', async () => {
  mocks.settings.mockResolvedValueOnce(status(['auto']));
  render('/secondary');
  await flush();
  expect(container.textContent).toBe('auto');
  mocks.settings.mockRejectedValueOnce(new Error('unavailable'));
  mocks.version++;
  render('/secondary');
  await flush();
  expect(mocks.settings).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe('auto');
});
