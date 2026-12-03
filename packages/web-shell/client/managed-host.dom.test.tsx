// @vitest-environment jsdom

// 【補足】このファイルの役割: managed-host.tsx の renderManagedAgentWebShell() を、本物の UI 部品
// （CodeMirror ベースの入力欄＝composer）込みで DOM 上に描画して検証する結合寄りのテスト。
// 「managed agent」モードでは、Web Shell は daemon へ直接 fetch せず、ホストが渡す ManagedAgentProvider
// （components/managed/managed-agent-provider.ts）経由でセッション取得・プロンプト送信を行う。
// ここでは、ホストが公開の「永続的な操作 ID」を返さない（turnId だけ返す）場合でも、
// 送信が成功扱いになり、未確認・再試行の UI が出ないことを確認する。
// （1 行目の @vitest-environment jsdom は jsdom 環境で実行する指定）
import { EditorView } from '@codemirror/view';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { renderManagedAgentWebShell } from './managed-host';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './components/managed/managed-agent-provider';

// 既存のホストセッションに対して、入力欄から実際に送信した場合の一連の流れを検証する:
// 1. hostSessionOnly で既存セッションを開いて描画する
// 2. CodeMirror のエディターに文字を入力し、送信ボタンを押す
// 3. provider.submitPrompt が 1 回だけ、本文と冪等キー（idempotencyKey: 重複送信防止用のキー）付きで呼ばれる
// 4. 入力欄が空になり、エラー表示や「送信未確認」の行・ボタンが出ない
// 5. 未サポートの API や素の fetch（ネットワーク）は一切呼ばれない
it('accepts a real composer submission without a public durable operation ID', async () => {
  const session: ManagedAgentSessionSummary = {
    sessionId: 'host-session',
    title: 'Host session',
    createdAt: 1,
    updatedAt: 1,
    admittedAt: 1,
    phase: 'created',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false },
  };
  // このテストで使ってはならないプロバイダー API。呼ばれたら例外を投げ、最後に未呼び出しを確認する。
  const unsupported = vi.fn(async () => {
    throw new Error('Unsupported host API');
  });
  // 送信を受け付けたら、セッションを完了状態（送信不可）にして turnId を返すホスト実装のモック。
  // 【補足】vi.fn<型>(...) でモック関数に ManagedAgentProvider['submitPrompt'] の型（インデックスアクセス型）を付けている。
  const submitPrompt = vi.fn<ManagedAgentProvider['submitPrompt']>(async () => {
    session.phase = 'completed';
    session.capabilities.canSend = false;
    return { sessionId: session.sessionId, turnId: 'accepted-turn' };
  });
  const provider: ManagedAgentProvider = {
    storageKey: 'host-composer:tenant:actor',
    canCancel: false,
    listSessions: unsupported,
    createSession: unsupported,
    cancel: unsupported,
    queryCancelOperation: unsupported,
    getSession: async () => ({ ...session }),
    getTranscript: async () => ({ events: [], lastEventId: 0 }),
    // イベント購読は何も流さず、AbortSignal で中断されるまで待つだけの非同期ジェネレーター（async *）。
    // unmount 時に中断されて終了する。`yield* []` は何も yield しないがジェネレーターとして成立させるための記述。
    async *subscribeEvents(_id, options) {
      await new Promise<void>((resolve) => {
        if (options.signal?.aborted) resolve();
        else
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
      });
      yield* [];
    },
    submitPrompt,
  };
  // provider を経由せずに fetch でネットワークに出たら失敗させるための番兵。
  const unexpectedFetch = vi.fn(async () => {
    throw new Error('Unexpected network request');
  });
  vi.stubGlobal('fetch', unexpectedFetch);
  localStorage.clear();
  sessionStorage.clear();
  const container = document.createElement('div');
  document.body.appendChild(container);
  let shell!: ReturnType<typeof renderManagedAgentWebShell>;
  // マイクロタスク（Promise の後続処理）を何周か回して、非同期の状態更新を描画に反映させるヘルパー。
  const flush = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  };
  try {
    await act(async () => {
      shell = renderManagedAgentWebShell(container, {
        managedAgentProvider: provider,
        hostSessionOnly: true,
        sessionId: session.sessionId,
        language: 'en',
      });
      await flush();
    });
    // CodeMirror の DOM（.cm-editor）から EditorView を取り出し、dispatch でテキストを挿入する（ユーザー入力の代わり）。
    const editorNode = container.querySelector<HTMLElement>('.cm-editor');
    expect(editorNode).not.toBeNull();
    const editor = EditorView.findFromDOM(editorNode!)!;
    await act(async () => {
      editor.dispatch({
        changes: { from: 0, insert: 'Run the existing host session' },
      });
      await flush();
    });
    const send = container.querySelector<HTMLButtonElement>(
      '[data-web-shell-composer-submit]',
    )!;
    expect(send.disabled).toBe(false);
    await act(async () => {
      send.click();
      await flush();
    });
    expect(submitPrompt).toHaveBeenCalledTimes(1);
    expect(submitPrompt).toHaveBeenCalledWith(
      session.sessionId,
      expect.objectContaining({ text: 'Run the existing host session' }),
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(editor.state.doc.toString()).toBe('');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    // The pending rows are `role="status"`, so the alert check above cannot
    // see them; match their actual copy instead of the word "unconfirmed",
    // which no longer appears in either row, and exclude their actions.
    // 送信待ちの行は `role="status"` なので、上の alert の確認では見えない。そこで「unconfirmed」という単語
    // （もうどちらの行にも出てこない）ではなく実際の文言で照合し、さらにそれらの操作ボタンが無いことも確認する。
    expect(container.textContent).not.toContain(
      'was not confirmed as submitted',
    );
    expect(
      [...container.querySelectorAll('button')].some(
        (button) => button.textContent === 'Retry the same request',
      ),
    ).toBe(false);
    expect(
      [...container.querySelectorAll('button')].some(
        (button) => button.textContent === 'Open the original conversation',
      ),
    ).toBe(false);
    expect(unsupported).not.toHaveBeenCalled();
    expect(unexpectedFetch).not.toHaveBeenCalled();
  } finally {
    if (shell) await act(async () => shell.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
