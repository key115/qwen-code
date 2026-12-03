// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { useManagedSessionRename } from './use-managed-session-rename';

// 【補足】このファイルの役割: use-managed-session-rename.ts の useManagedSessionRename フック
// （セッション名の変更エディターの開閉・送信・エラー表示を管理する。ManagedSessionsPage.tsx から利用）を
// 検証するテスト。1 行目の `@vitest-environment jsdom` は DOM 付き環境で実行させる vitest の指定。
// 主な検証観点:
// - 二重送信の防止と、応答不明（通信断など）後の再送で同じ冪等キー（idempotencyKey）を再利用すること
// - 名前や対象セッションが変わったら新しい冪等キーを使うこと
// - セッション/プロバイダー切り替え後に届いた古い応答を無視すること
// - 権限（canRename）・interactive・provider.renameSession のすべてが揃わないと機能を無効化すること

// 【補足】テスト用のセッション概要を作るヘルパー。canRename で「名前変更可能」権限を切り替えられる。
function summary(id: string, canRename = true): ManagedAgentSessionSummary {
  return {
    sessionId: id,
    title: `Title ${id}`,
    createdAt: 1,
    admittedAt: 1,
    updatedAt: 1,
    phase: 'agent_running',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: false, canCancel: true, canRename },
  };
}

describe('useManagedSessionRename', () => {
  let root: Root;
  let latest: ReturnType<typeof useManagedSessionRename>;
  const onRenamed = vi.fn();

  // 【補足】フックを呼んで戻り値を latest に保存するだけの検証用コンポーネント（何も描画しない）。
  // `{ provider, id, ... }: { ... }` は props の分割代入と型注釈を同時に書く TypeScript の書き方。
  function Probe({
    provider,
    id,
    allowed,
    interactive,
  }: {
    provider: ManagedAgentProvider;
    id: string;
    allowed: boolean;
    interactive: boolean;
  }) {
    latest = useManagedSessionRename(
      provider,
      'client',
      id,
      summary(id, allowed),
      interactive,
      onRenamed,
    );
    return null;
  }

  beforeEach(() => {
    onRenamed.mockReset();
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  // 【補足】act() 内で描画し、エフェクト（アンマウント時の中断処理など）まで反映させてから戻る。
  // 同じ root に props を変えて再描画すると、フックの依存値変更（セッション切り替え等）を再現できる。
  async function render(
    provider: ManagedAgentProvider,
    id = 'A',
    allowed = true,
    interactive = true,
  ) {
    await act(async () => {
      root.render(
        <Probe
          provider={provider}
          id={id}
          allowed={allowed}
          interactive={interactive}
        />,
      );
    });
  }

  // 【補足】手順:
  // 1. 1 回目の renameSession を保留状態にして送信し、続けて同じ名前を再送信しても
  //    API は 1 回しか呼ばれず（二重送信防止）、エディターは busy のままであることを確認する。
  // 2. 1 回目を TypeError（応答喪失）で失敗させると、入力値を残したままエラー表示に戻ることを確認する。
  // 3. 同じ名前で再送信すると、1 回目と同じ冪等キーが使われることを確認する。サーバー側で
  //    実は 1 回目が成功していた場合でも、重複した変更として扱われずに済むため。
  // 4. 成功時は onRenamed にサーバーが保存した名前（Stored name）が渡り、エディターが閉じる。
  it('renames a running Session, blocks duplicate submits, and reuses the key after an unknown result', async () => {
    let reject!: (error: Error) => void;
    const renameSession = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, fail) => {
            reject = fail;
          }),
      )
      .mockResolvedValue({ displayName: 'Stored name' });
    const provider = { renameSession } as unknown as ManagedAgentProvider;
    await render(provider);
    act(() => latest.open());
    let request!: Promise<void>;
    act(() => {
      request = latest.submit('Requested name');
    });
    await act(async () => {
      await latest.submit('Requested name');
    });
    expect(renameSession).toHaveBeenCalledOnce();
    expect(latest.editor?.busy).toBe(true);
    expect(onRenamed).not.toHaveBeenCalled();
    await act(async () => {
      reject(new TypeError('Lost response'));
      await request;
    });
    expect(latest.editor).toMatchObject({
      value: 'Requested name',
      busy: false,
      error: 'Lost response',
    });
    await act(async () => {
      await latest.submit('Requested name');
    });
    expect(renameSession.mock.calls[1][2].idempotencyKey).toBe(
      renameSession.mock.calls[0][2].idempotencyKey,
    );
    expect(onRenamed).toHaveBeenCalledWith('A', 'Stored name');
    expect(latest.editor).toBeUndefined();
  });

  // 【補足】失敗後にユーザーが名前を書き換えて送信した場合は、別の意図（intent）として
  // 新しい冪等キーを発行することを確認する（前回の名前の再送と混同しないため）。
  it('uses a new key when the user changes the submitted name', async () => {
    const renameSession = vi.fn().mockRejectedValue(new Error('Unavailable'));
    await render({ renameSession } as unknown as ManagedAgentProvider);
    act(() => latest.open());
    await act(async () => {
      await latest.submit('First');
    });
    await act(async () => {
      latest.setValue('Second');
    });
    await act(async () => {
      await latest.submit('Second');
    });
    expect(renameSession.mock.calls[1][2].idempotencyKey).not.toBe(
      renameSession.mock.calls[0][2].idempotencyKey,
    );
  });

  // 【補足】選択中のセッション A に名前変更権限が無くても（supported は false）、サイドバーから
  // 別のセッション B を対象に open(summary('B')) すれば、B の権限に基づいて名前変更できることを確認する。
  it('renames the sidebar target independently of the selected Session permission', async () => {
    const renameSession = vi
      .fn()
      .mockResolvedValue({ displayName: 'Stored B' });
    await render(
      { renameSession } as unknown as ManagedAgentProvider,
      'A',
      false,
    );
    expect(latest.supported).toBe(false);
    act(() => latest.open(summary('B')));
    expect(latest.editor?.value).toBe('Title B');
    await act(async () => {
      await latest.submit('Requested B');
    });
    expect(renameSession).toHaveBeenCalledWith(
      'B',
      'Requested B',
      expect.objectContaining({ idempotencyKey: expect.any(String) }),
    );
    expect(onRenamed).toHaveBeenCalledWith('B', 'Stored B');
  });

  // 【補足】B への送信が応答不明で失敗した後、対象を C に切り替えて同じ名前を送信した場合、
  // 同じ名前でも対象セッションが違うので別の冪等キーを使うことを確認する（B 用のキーを C に流用しない）。
  it('uses a separate intent when the sidebar target changes after an unknown result', async () => {
    const renameSession = vi.fn().mockRejectedValue(new Error('Lost response'));
    await render({ renameSession } as unknown as ManagedAgentProvider);
    act(() => latest.open(summary('B')));
    await act(async () => {
      await latest.submit('Same name');
    });
    act(() => {
      latest.close();
      latest.open(summary('C'));
    });
    await act(async () => {
      await latest.submit('Same name');
    });
    expect(renameSession.mock.calls.map(([id]) => id)).toEqual(['B', 'C']);
    expect(renameSession.mock.calls[1][2].idempotencyKey).not.toBe(
      renameSession.mock.calls[0][2].idempotencyKey,
    );
  });

  // 【補足】送信中にセッション（A→B）またはプロバイダー（別オブジェクト）を切り替えるパラメータ化テスト。
  // 切り替えでフック内の AbortController が中断され、その後に古いリクエストが成功しても
  // onRenamed を呼ばず、新しく開いたエディターの内容（Title B / Title A）を上書きしないことを確認する。
  // `{ ...provider }` は中身が同じでも別参照の新オブジェクトを作るスプレッド構文で、React の依存配列は
  // 参照で比較するため「プロバイダー変更」として扱われる。
  it.each(['session', 'provider'] as const)(
    'ignores late success after switching %s and keeps the new editor',
    async (switchKind) => {
      let resolve!: (result: { displayName: string }) => void;
      const renameSession = vi.fn().mockImplementation(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
      const provider = { renameSession } as unknown as ManagedAgentProvider;
      await render(provider);
      act(() => latest.open());
      let request!: Promise<void>;
      act(() => {
        request = latest.submit('Old result');
      });
      await render(
        switchKind === 'provider' ? { ...provider } : provider,
        switchKind === 'session' ? 'B' : 'A',
      );
      act(() => latest.open());
      expect(latest.editor?.value).toBe(
        switchKind === 'session' ? 'Title B' : 'Title A',
      );
      await act(async () => {
        resolve({ displayName: 'Old result' });
        await request;
      });
      expect(renameSession.mock.calls[0][2].signal.aborted).toBe(true);
      expect(onRenamed).not.toHaveBeenCalled();
      expect(latest.editor?.value).toBe(
        switchKind === 'session' ? 'Title B' : 'Title A',
      );
    },
  );

  // 【補足】サーバーが通知する権限（canRename）が false ならエディターを開けず API も呼ばれないこと、
  // interactive が false の場合や provider に renameSession が無い場合も supported が false になることを確認する。
  it('requires both advertised permission and an interactive provider method', async () => {
    const renameSession = vi.fn();
    const provider = { renameSession } as unknown as ManagedAgentProvider;
    await render(provider, 'A', false);
    act(() => latest.open());
    await act(async () => {
      await latest.submit('Forbidden');
    });
    expect(latest.editor).toBeUndefined();
    expect(renameSession).not.toHaveBeenCalled();
    await render(provider, 'A', true, false);
    expect(latest.supported).toBe(false);
    await render({} as ManagedAgentProvider);
    expect(latest.supported).toBe(false);
  });
});
