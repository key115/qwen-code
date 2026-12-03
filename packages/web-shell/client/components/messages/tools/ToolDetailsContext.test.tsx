// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../../adapters/types';
import { I18nProvider } from '../../../i18n';
import { managedEventsToMessages } from '../../managed/managed-session-messages';
import {
  ToolDetailsContext,
  type ToolDetailsLoader,
} from './ToolDetailsContext';

// 【補足】このファイルの役割: ToolDetailsContext.tsx の「ツール詳細（args / rawOutput）の遅延取得」が、
// 実際のツール行コンポーネント（../ToolGroup.tsx の ToolLine）経由で正しく動くかを検証する。
// - 遅延取得は Managed セッション（managed/ManagedSessionsPage.tsx 等が Provider で取得関数を配る）
//   で使われ、一覧には軽量なツール呼び出しだけが届き、展開時にサーバーへ詳細を取りに行く。
// - 検証の観点:
//   1. 展開・表示されるまで取得しない（無駄な通信をしない）
//   2. 既に args / rawOutput がある場合は再取得しない、対応外のツールでは取得しない
//   3. シェルの結果が後から届いた（リビジョン sourceSequence が上がった）ら再取得する
//   4. 取得関数（＝表示中のセッション）が切り替わったら、古い取得を中断し遅れて届いた結果を捨てる
//      （別セッションの出力が漏れて表示されるのを防ぐ）
// - 取得関数は vi.fn<ToolDetailsLoader>() のモックで、呼ばれた回数・引数と返す値をテストごとに制御する。

// 【補足】ToolGroup が参照する WebShellContexts を、空の Map を既定値に持つ最小限のコンテキストに
// 差し替える。本物のモジュールはアプリ全体の多数のコンテキストや依存を読み込むため、
// テストに必要な TodoTimelineContext / TodoDetailContext だけを用意している。
vi.mock('../../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

// 【補足】ToolLine はトップレベル await の動的 import で読み込む。
// 【推測】vi.mock による差し替えが確実に適用された後で ToolGroup（とその依存）を評価させるため。
const { ToolLine } = await import('../ToolGroup');
let root: Root | undefined;
let container: HTMLDivElement;
afterEach(() => {
  if (root) act(() => root?.unmount());
  container?.remove();
  root = undefined;
});

// 【補足】英語 UI で描画するヘルパー。root を使い回すため、2 回目以降の呼び出しは同じルートへの
// 再描画（props の更新）になる。これにより「同じコンポーネントに新しい props が届いた」状況を再現できる。
function render(children: ReactNode) {
  if (!root) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  act(() =>
    root?.render(<I18nProvider language="en">{children}</I18nProvider>),
  );
}

// 【補足】テスト用のツール呼び出しを作るファクトリ。既定は「失敗した read_file」で、args / rawOutput を
// 持たない（＝詳細の遅延取得が必要な）状態。overrides で一部だけ上書きできる。
// Partial<T> は T の全プロパティを省略可能にした型。
function tool(overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'turn:item-1',
    toolName: 'read_file',
    status: 'failed',
    ...overrides,
  };
}

// 【補足】外から resolve できる Promise（deferred）を作るヘルパー。取得関数の応答タイミングを
// テスト側で自由に制御し、「応答が届く前に別の取得関数へ切り替わる」順序を再現するために使う。
// `let resolve!:` の `!` は「代入前に使わないことを保証する」明確な代入アサーション
// （Promise のコンストラクタ内で代入されるため、TypeScript の未初期化エラーを抑える）。
// Awaited<ReturnType<ToolDetailsLoader>> は取得関数の戻り値 Promise の中身の型。
function deferred() {
  let resolve!: (value: Awaited<ReturnType<ToolDetailsLoader>>) => void;
  const promise = new Promise<Awaited<ReturnType<ToolDetailsLoader>>>(
    (done) => {
      resolve = done;
    },
  );
  return { promise, resolve };
}

// 【補足】失敗した ReadFile のカードは、閉じている間は取得せず、ユーザーが展開
// （aria-expanded="false" の要素をクリック）したときに初めて取得する。取得関数には callId と
// AbortSignal が渡され、取得したエラーメッセージがカードに表示されることを確認する。
it('loads the recorded ReadFile error only after its failed card is opened', async () => {
  const error = 'Absolute paths are not allowed: /tmp/pr-14599.diff';
  const load = vi.fn<ToolDetailsLoader>().mockResolvedValue({
    args: { path: '/tmp/pr-14599.diff' },
    rawOutput: error,
  });
  render(
    <ToolDetailsContext.Provider value={load}>
      <ToolLine tool={tool()} />
    </ToolDetailsContext.Provider>,
  );
  expect(load).not.toHaveBeenCalled();
  await act(async () => {
    container.querySelector<HTMLElement>('[aria-expanded="false"]')?.click();
  });
  expect(load).toHaveBeenCalledWith('turn:item-1', expect.any(AbortSignal));
  expect(container.textContent).toContain(error);
});

// 【補足】シェルの記録済み出力が空文字列のとき、「出力が取得できない（Output is unavailable）」ではなく
// 「出力なし（No output）」と表示し、取得した args からコマンド（'true'）も復元して表示することを確認する。
// 空文字列（記録あり・中身なし）と undefined（記録なし）を区別できているかの検証。
it('renders a recorded empty Shell result as No output and restores its command', async () => {
  const load = vi.fn<ToolDetailsLoader>().mockResolvedValue({
    args: { command: 'true' },
    rawOutput: '',
  });
  await act(async () => {
    render(
      <ToolDetailsContext.Provider value={load}>
        <ToolLine
          tool={tool({ toolName: 'run_shell_command', status: 'completed' })}
          forceExpanded
        />
      </ToolDetailsContext.Provider>,
    );
  });
  expect(container.textContent).toContain('No output');
  expect(container.textContent).toContain('true');
  expect(container.textContent).not.toContain('Output is unavailable');
});

// 【補足】args と rawOutput が両方そろっているツールは取得関数を呼ばず、既存の出力をそのまま表示する。
it('preserves already recorded input and output without requesting them again', async () => {
  const load = vi.fn<ToolDetailsLoader>();
  await act(async () => {
    render(
      <ToolDetailsContext.Provider value={load}>
        <ToolLine
          tool={tool({
            args: { path: 'readme.md' },
            rawOutput: 'Existing error',
          })}
          forceExpanded
        />
      </ToolDetailsContext.Provider>,
    );
  });
  expect(load).not.toHaveBeenCalled();
  expect(container.textContent).toContain('Existing error');
});

// 【補足】write_file のように詳細の遅延取得の対象外のツールでは、展開しても取得関数を呼ばない。
it('does not read details for unsupported tools', async () => {
  const load = vi.fn<ToolDetailsLoader>();
  await act(async () => {
    render(
      <ToolDetailsContext.Provider value={load}>
        <ToolLine tool={tool({ toolName: 'write_file' })} forceExpanded />
      </ToolDetailsContext.Provider>,
    );
  });
  expect(load).not.toHaveBeenCalled();
});

// 【補足】展開状態（forceExpanded）でも、ツールグループ内で実際に見えていない（detailsVisible=false）
// 間は取得せず、見えるようになった時点で 1 回だけ取得することを確認する。
it('waits until an expanded card becomes visible in its tool group', async () => {
  const load = vi.fn<ToolDetailsLoader>().mockResolvedValue({
    rawOutput: 'Saved error',
  });
  const show = (detailsVisible: boolean) =>
    render(
      <ToolDetailsContext.Provider value={load}>
        <ToolLine tool={tool()} forceExpanded detailsVisible={detailsVisible} />
      </ToolDetailsContext.Provider>,
    );
  await act(async () => show(false));
  expect(load).not.toHaveBeenCalled();
  await act(async () => show(true));
  expect(load).toHaveBeenCalledOnce();
  expect(container.textContent).toContain('Saved error');
});

// 【補足】Managed セッションでは、ツール完了イベント（tool_completed）が先に届き、シェルの出力は
// 後から保存されることがある。その流れを再現する:
// 1. sourceSequence=11 のイベントで描画 → 1 回目の取得は rawOutput 無し →「Output is unavailable」
// 2. sourceSequence=12 の同じツールのイベントで再描画 → リビジョン（toolDetailsRevision）が上がった
//    ので再取得し、遅れて保存された出力 'late-saved-output' が詳細欄に表示される
// 開いたままのカードが古い「出力なし」表示のまま固まらないことの検証。
it('reloads an opened Shell card when its result arrives after the completed receipt', async () => {
  const command = 'printf late-saved-output';
  const load = vi
    .fn<ToolDetailsLoader>()
    .mockResolvedValueOnce({ args: { command }, rawOutput: undefined })
    .mockResolvedValueOnce({
      args: { command },
      rawOutput: 'late-saved-output',
    });
  const show = (sourceSequence: number) => {
    const message = managedEventsToMessages(
      [
        {
          id: 1,
          at: 1000,
          type: 'tool_completed',
          sessionId: 'session-1',
          turnId: 'turn-1',
          data: {
            itemId: 'item-1',
            toolCallId: 'call-1',
            toolName: 'run_shell_command',
            sourceSequence,
          },
        },
      ],
      '[truncated]',
    )[0];
    if (message.role !== 'tool_group') throw new Error('Missing tool group');
    render(
      <ToolDetailsContext.Provider value={load}>
        <ToolLine tool={message.tools[0]} forceExpanded />
      </ToolDetailsContext.Provider>,
    );
  };
  await act(async () => show(11));
  expect(load).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('Output is unavailable');
  await act(async () => show(12));
  expect(load).toHaveBeenCalledTimes(2);
  expect(
    container.querySelector('[class*="shellDetails"] > pre')?.textContent,
  ).toBe('late-saved-output');
  expect(container.textContent).not.toContain('Output is unavailable');
});

// 【補足】既に旧形式の文字列プレビュー（'legacy preview'）が rawOutput にあっても、args が無いため
// 取得が走り、取得結果が構造化されたシェル結果（type: 'shell_result'）ならそちらを優先して表示する
// （ToolDetailsContext.tsx のマージ規則）。標準出力・作業ディレクトリ・終了コードが表示され、
// 旧プレビューは表示されないことを確認する。
it('uses a loaded structured Shell result when a legacy preview was already present', async () => {
  const load = vi.fn<ToolDetailsLoader>().mockResolvedValue({
    args: { command: 'exit 7' },
    rawOutput: {
      type: 'shell_result',
      version: 1,
      text: 'display text',
      output: 'structured stdout',
      directory: '/workspace/project',
      exitCode: 7,
      signal: null,
      pid: null,
      error: null,
      outcome: 'failed',
      notices: [],
      truncated: false,
      outputFiles: [],
    },
  });
  await act(async () =>
    render(
      <ToolDetailsContext.Provider value={load}>
        <ToolLine
          tool={tool({
            toolName: 'run_shell_command',
            rawOutput: 'legacy preview',
          })}
          forceExpanded
        />
      </ToolDetailsContext.Provider>,
    ),
  );
  expect(load).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain('structured stdout');
  expect(container.textContent).toContain('/workspace/project');
  expect(container.textContent).toContain('Exited with code 7');
  expect(container.textContent).not.toContain('legacy preview');
});

// 【補足】表示中のセッション（＝取得関数）が切り替わったときの安全性の検証:
// 1. loadFirst で取得開始 → すぐ loadSecond に切り替え → 1 回目の取得の AbortSignal が中断済みになる
// 2. 遅れて 1 回目の応答が届いても、前のセッションの出力は表示しない（情報漏れ防止）
// 3. 2 回目の応答は表示される
// 4. さらに別の取得関数に切り替えると、応答待ちの間は直前のセッションの出力も消える
it('hides the previous Session output and ignores a late response after switching loaders', async () => {
  const first = deferred();
  const second = deferred();
  const loadFirst = vi.fn<ToolDetailsLoader>().mockReturnValue(first.promise);
  const loadSecond = vi.fn<ToolDetailsLoader>().mockReturnValue(second.promise);
  const value = tool();
  const show = (load: ToolDetailsLoader) =>
    render(
      <ToolDetailsContext.Provider value={load}>
        <ToolLine tool={value} forceExpanded />
      </ToolDetailsContext.Provider>,
    );
  show(loadFirst);
  show(loadSecond);
  expect(loadFirst.mock.calls[0][1].aborted).toBe(true);
  await act(async () => {
    first.resolve({ rawOutput: 'Private first-session output' });
  });
  expect(container.textContent).not.toContain('Private first-session output');
  await act(async () => {
    second.resolve({ rawOutput: 'Current second-session output' });
  });
  expect(container.textContent).toContain('Current second-session output');
  const third = deferred();
  show(() => third.promise);
  expect(container.textContent).not.toContain('Current second-session output');
});
