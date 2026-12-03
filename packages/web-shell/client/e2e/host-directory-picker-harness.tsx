import React, { useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import '../styles/standalone.css';

// 【補足】このファイルの役割: 「ホスト側のディレクトリ選択ダイアログ」連携の E2E ハーネス。
// host-directory-picker-harness.html から読み込まれ、web-shell.host-directory-picker.spec.ts が使う。
// Web Shell の onPickWorkspaceDirectory（埋め込み先ホストがワークスペース用ディレクトリを
// 選ばせるためのコールバック）に偽実装を渡し、次を検証できるようにする:
//   - 呼び出し回数（host-picker-calls）と中断（AbortSignal）されたピッカー ID（host-picker-aborted）
//   - テストから 'host-picker-result' カスタムイベントで結果（パス/エラー/キャンセル）を返す
//   - interactiveHost=true なら、ホスト側ダイアログを模した画面を実際に表示する
//   - hostPicker=false ならコールバック自体を渡さない（ホストが機能を提供しない場合）
// 下の動的 import の `@vite-ignore` は Vite の動的 import 警告を抑止する指示。
const indexEntry = '../index.tsx';
const { WebShellWithProviders } = await import(/* @vite-ignore */ indexEntry);
const params = new URLSearchParams(window.location.search);
document.documentElement.classList.add('theme-dark', 'dark');

// 【補足】テストから返されるピッカー結果。id でどの呼び出しへの応答かを識別する。
interface PickerResult {
  id: number;
  path?: string;
  error?: string;
}

// 【補足】pending は「未解決のピッカー呼び出し ID → Promise の resolve/reject」の対応表。
// useRef に入れるのは、値の変更で再描画させず、描画をまたいで同じ Map を保持するため。
function HostDirectoryPickerHarness() {
  const pending = useRef(
    new Map<
      number,
      { resolve: (path?: string) => void; reject: (error: Error) => void }
    >(),
  );
  const sequence = useRef(0);
  const [calls, setCalls] = useState(0);
  const [aborted, setAborted] = useState<number[]>([]);
  const [activePicker, setActivePicker] = useState<number>();
  const [hostPath, setHostPath] = useState('/srv/');
  // 【補足】'host-picker-result' イベントを受けたら、対応する Promise を解決（パスを返す、
  // path 無しならキャンセル扱い）するか、error があれば reject する。
  // 既に解決済み・未知の ID のイベントは無視する。
  useEffect(() => {
    const complete = (event: Event) => {
      const result = (event as CustomEvent<PickerResult>).detail;
      const request = pending.current.get(result.id);
      if (!request) return;
      pending.current.delete(result.id);
      setActivePicker((active) => (active === result.id ? undefined : active));
      if (result.error) request.reject(new Error(result.error));
      else request.resolve(result.path);
    };
    window.addEventListener('host-picker-result', complete);
    return () => window.removeEventListener('host-picker-result', complete);
  }, []);

  // 【補足】描画内容:
  //   1. hidden の <output> 2 つ: 呼び出し回数と中断された ID 一覧を DOM に書き出し、
  //      spec が getByTestId(...) で読めるようにする（画面には表示しない）。
  //   2. interactiveHost=true かつピッカー実行中のときだけ、ホスト側ダイアログの代役を出す。
  //      「Select host directory」は入力中のパスで、「Cancel host selection」は path 無し
  //      （＝キャンセル）で 'host-picker-result' イベントを投げ、上の useEffect 経由で Promise を解決する。
  //   3. Web Shell 本体。onPickWorkspaceDirectory に偽のホストピッカーを渡す。
  //      呼ばれるたびに連番 ID を振り、Promise を pending に登録して返す（解決はテスト側のイベント待ち）。
  //      AbortSignal が発火したら aborted に ID を記録し、表示中のダイアログを閉じる。
  return (
    <>
      <output data-testid="host-picker-calls" hidden>
        {calls}
      </output>
      <output data-testid="host-picker-aborted" hidden>
        {JSON.stringify(aborted)}
      </output>
      {params.get('interactiveHost') === 'true' &&
        activePicker !== undefined && (
          <div
            role="dialog"
            aria-label="Host directory browser"
            aria-modal="true"
            style={{
              position: 'fixed',
              inset: 120,
              zIndex: 100000,
              padding: 32,
              color: '#eee',
              background: '#202020',
              border: '1px solid #777',
            }}
          >
            <h2>Host directory browser</h2>
            <label htmlFor="host-directory-path">
              Directory on connected daemon
            </label>
            <input
              id="host-directory-path"
              autoFocus
              value={hostPath}
              onChange={(event) => setHostPath(event.target.value)}
              style={{ display: 'block', width: '100%', margin: '24px 0' }}
            />
            <button
              type="button"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('host-picker-result', {
                    detail: { id: activePicker, path: hostPath },
                  }),
                )
              }
            >
              Select host directory
            </button>
            <button
              type="button"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('host-picker-result', {
                    detail: { id: activePicker },
                  }),
                )
              }
            >
              Cancel host selection
            </button>
          </div>
        )}
      <WebShellWithProviders
        baseUrl={params.get('daemon') ?? window.location.origin}
        sessionId={params.get('sessionId') ?? undefined}
        theme="dark"
        language="en"
        onPickWorkspaceDirectory={
          params.get('hostPicker') === 'false'
            ? undefined
            : (opts?: { signal?: AbortSignal }) => {
                const id = ++sequence.current;
                setCalls(id);
                setActivePicker(id);
                opts?.signal?.addEventListener(
                  'abort',
                  () => {
                    setAborted((previous) => [...previous, id]);
                    setActivePicker((active) =>
                      active === id ? undefined : active,
                    );
                  },
                  { once: true },
                );
                // Deliberately ignore abort when settling, so the public shell
                // must reject stale results independently of host cooperation.
                // 解決時にはあえて中断（abort）を無視する。こうすることで、ホストが協力しなくても
                // 公開版の Web Shell 側が古い（stale な）結果を自力で破棄する必要がある状況を作る。
                // 【補足】つまり abort 後に結果イベントが届いても Promise は普通に解決される。
                // それを Web Shell が無視できるかを spec で確認する。
                return new Promise<string | undefined>((resolve, reject) => {
                  pending.current.set(id, { resolve, reject });
                });
              }
        }
      />
    </>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <HostDirectoryPickerHarness />
  </React.StrictMode>,
);
