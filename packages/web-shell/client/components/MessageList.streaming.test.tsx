// @vitest-environment jsdom
import { act, startTransition, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Message, PermissionRequest } from '../adapters/types';
import {
  WebShellCustomizationProvider,
  type MarkdownRenderContext,
} from '../customization';
import { I18nProvider } from '../i18n';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';

// 【補足】このファイルの役割: MessageList.tsx の「実効ストリーミング状態」の判定を検証するテスト。
// 背景: 復元したリプレイ（過去セッションの再表示）では、セッション全体はアイドル（応答していない）なのに
// assistant / thinking メッセージに isStreaming: true が残ってしまうことがある。MessageList は
//   1. アイドル描画のときにそうした行を「確定済み（settled）」として表示し、
//   2. その行の ID と内容を「ラッチ（latch）」に記録し、
//   3. 次に応答中（isResponding=true）になっても、内容が変わらない限り確定済みのまま保つ。
// ここでは customization の transformMarkdown フックをモックし、引数 context.isStreaming が
// true なら 'citation pending'、false なら 'citation settled' を返させることで、
// 各行が「ストリーミング中」として描画されたか「確定済み」として描画されたかを観測している。
// 関連: MessageList.tsx の settledStaleMessagesRef / staleStreamingContentSignature。

// 【補足】WebShellContexts を最小限のモックに差し替える。本物は多くの依存を持つため、
// テストに必要な 3 つの Context（コンパクト表示フラグ、TODO 関連）だけを用意する。
// vi.mock は import より先に評価されるため、本体側はこの後の動的 import（await import）で読み込む。
vi.mock('../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    CompactModeContext: createContext(false),
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { CompactModeContext } = await import('../WebShellContexts');
const { MessageList } = await import('./MessageList');

// 【補足】React に「act() 環境で動いている」ことを伝えるフラグ。無いと act 外更新の警告が出る。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

// 【補足】各テスト後にマウントした React ルートを全てアンマウントし、DOM と
// stubGlobal した ResizeObserver を元に戻す（テスト間で状態が漏れないようにする）。
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.unstubAllGlobals();
});

type StreamingRole = 'assistant' | 'thinking' | 'tool_group';
// 【補足】閉じ括弧の無い Markdown リンク（ストリーミング途中で切れた引用を模したもの）。
// 実際の transformMarkdown は「ストリーミング中なら未完成の引用を pending 表示」のような処理を想定している。
const content = 'Answer [source](https://example.com/incomplete';

// 【補足】ロールごとのテスト用メッセージを作る。tool_group の場合は本文ではなく
// thoughts（ツール呼び出しに付随する思考テキスト）側に content / isStreaming を持たせる。
function messageFor(role: StreamingRole, isStreaming: boolean): Message {
  if (role === 'tool_group') {
    return {
      id: 'response',
      role,
      tools: [{ callId: 'read-1', toolName: 'ReadFile', status: 'completed' }],
      thoughts: [{ content, isStreaming }],
    };
  }
  return { id: 'response', role, content, isStreaming };
}

// 【補足】transformMarkdown に渡される context.source の期待値。tool_group 内の思考も 'thinking' 扱い。
function markdownSource(role: StreamingRole): 'assistant' | 'thinking' {
  return role === 'assistant' ? 'assistant' : 'thinking';
}

interface RenderOptions {
  compactMode?: boolean;
  pendingApproval?: PermissionRequest | null;
  sessionKey?: string;
}

// 【補足】MessageList を jsdom にマウントし、同じルートへ props を変えて再描画できる render 関数を返す。
// 戻り値の render(isResponding, nextMessages, options) を何度も呼ぶことで、
// 「アイドル → 応答中」「メッセージが増える」などの状態遷移を 1 つのコンポーネントインスタンス上で再現する
// （ラッチは useRef に保持されるので、同じインスタンスで再描画しないと検証にならない）。
// ResizeObserver は jsdom に無いため、何もしないダミークラスで差し替えている。
function mountMessages(
  messages: Message[],
  renderMode: 'document' | 'interactive' = 'document',
) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const transformMarkdown = vi.fn(
    (_content: string, context: MarkdownRenderContext) =>
      context.isStreaming ? 'citation pending' : 'citation settled',
  );
  const customization = { markdown: { transformMarkdown } };
  const render = (
    isResponding: boolean,
    nextMessages: Message[] = messages,
    options: RenderOptions = {},
  ) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={customization}>
            <CompactModeContext.Provider value={options.compactMode ?? false}>
              <TranscriptRenderModeProvider value={renderMode}>
                <MessageList
                  messages={nextMessages}
                  pendingApproval={options.pendingApproval ?? null}
                  isResponding={isResponding}
                  sessionKey={options.sessionKey}
                />
              </TranscriptRenderModeProvider>
            </CompactModeContext.Provider>
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
  };
  return { container, transformMarkdown, render };
}

// 【補足】「ユーザーの質問 + 指定ロールの応答 1 件」という最小のトランスクリプトをマウントする。
function mountTranscript(
  role: StreamingRole,
  isStreaming: boolean,
  renderMode: 'document' | 'interactive' = 'document',
) {
  const message = messageFor(role, isStreaming);
  const mountedView = mountMessages(
    [{ id: 'prompt', role: 'user', content: 'Question' }, message],
    renderMode,
  );
  return { ...mountedView, message };
}

describe('MessageList effective Markdown streaming state', () => {
  // 【補足】interactive モードで、応答中は pending 表示だった assistant 行が、
  // セッションがアイドルになった時点（メッセージ自体の isStreaming は true のまま）で確定表示に切り替わること。
  it('settles the visible interactive assistant row when the session becomes idle', () => {
    const { container, transformMarkdown, render } = mountTranscript(
      'assistant',
      true,
      'interactive',
    );
    render(true);
    expect(container.textContent).toContain('citation pending');
    render(false);
    expect(transformMarkdown).toHaveBeenLastCalledWith(content, {
      source: 'assistant',
      isStreaming: false,
    });
    expect(container.textContent).toContain('citation settled');
    expect(container.textContent).not.toContain('citation pending');
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest 相当）。%s にロール名が入る。
  // 応答状態だけがアイドルに変わった場合に、3 種のロールすべてが再描画されて確定表示になること、
  // かつ元の message オブジェクトは書き換えられていない（コピーで確定させている）ことを確認する。
  it.each(['assistant', 'thinking', 'tool_group'] as const)(
    'settles stale %s content when only the session response state completes',
    (role) => {
      const { container, message, transformMarkdown, render } = mountTranscript(
        role,
        true,
      );
      const source = role === 'assistant' ? 'assistant' : 'thinking';

      render(true);
      expect(transformMarkdown).toHaveBeenLastCalledWith(content, {
        source,
        isStreaming: true,
      });
      expect(container.textContent).toContain('citation pending');
      const activeCalls = transformMarkdown.mock.calls.length;

      render(false);
      expect(transformMarkdown.mock.calls.length).toBeGreaterThan(activeCalls);
      expect(transformMarkdown).toHaveBeenLastCalledWith(content, {
        source,
        isStreaming: false,
      });
      expect(container.textContent).toContain('citation settled');
      expect(container.textContent).not.toContain('citation pending');
      expect(message).toEqual(messageFor(role, true));
    },
  );

  // 【補足】履歴を開いた直後（最初の描画からアイドル）でも、isStreaming が残った行を確定表示すること。
  it.each(['assistant', 'thinking', 'tool_group'] as const)(
    'renders stale historical %s content as settled on initial idle mount',
    (role) => {
      const { container, transformMarkdown, render } = mountTranscript(
        role,
        true,
      );
      render(false);
      expect(transformMarkdown).toHaveBeenLastCalledWith(content, {
        source: role === 'assistant' ? 'assistant' : 'thinking',
        isStreaming: false,
      });
      expect(container.textContent).toContain('citation settled');
      expect(container.textContent).not.toContain('citation pending');
    },
  );

  // 【補足】もともと isStreaming: false の行は、セッションが応答中になってもストリーミング扱いされないこと。
  it.each(['assistant', 'thinking', 'tool_group'] as const)(
    'keeps an already-settled %s row settled when the session becomes active',
    (role) => {
      const { container, transformMarkdown, render } = mountTranscript(
        role,
        false,
      );
      render(false);
      render(true);
      expect(transformMarkdown.mock.calls.length).toBeGreaterThan(0);
      expect(
        transformMarkdown.mock.calls.every(
          ([, context]) => context.isStreaming === false,
        ),
      ).toBe(true);
      expect(container.textContent).toContain('citation settled');
      expect(container.textContent).not.toContain('citation pending');
    },
  );

  // 【補足】ラッチの中心的な検証: アイドル時に確定させた古い行が、次に応答中になっても
  // pending 表示に「復活」しないこと（復活すると過去の回答が再び書きかけ表示になってしまう）。
  it.each(['assistant', 'thinking', 'tool_group'] as const)(
    'does not revive a settled stale %s row when the session becomes active',
    (role) => {
      const { container, transformMarkdown, render } = mountTranscript(
        role,
        true,
      );
      render(false);
      expect(container.textContent).toContain('citation settled');

      render(true);
      expect(
        transformMarkdown.mock.calls.every(
          ([, context]) => context.isStreaming === false,
        ),
      ).toBe(true);
      expect(container.textContent).toContain('citation settled');
      expect(container.textContent).not.toContain('citation pending');
    },
  );

  // 【補足】古い行の確定と新しいターンのストリーミングが共存できること。
  // ラッチは ID 単位なので、新しく追加された 'live' 行には影響せず pending 表示のままになる。
  it('keeps a new live turn streaming while a settled stale row stays settled', () => {
    const prompt: Message = { id: 'prompt', role: 'user', content: 'Question' };
    const stale = messageFor('assistant', true);
    const { container, transformMarkdown, render } = mountMessages([
      prompt,
      stale,
    ]);
    render(false);
    expect(container.textContent).toContain('citation settled');

    render(true, [
      prompt,
      stale,
      { id: 'prompt-2', role: 'user', content: 'Follow up' },
      {
        id: 'live',
        role: 'assistant',
        content: 'Live answer',
        isStreaming: true,
      },
    ]);

    const staleCalls = transformMarkdown.mock.calls.filter(
      ([text]) => text === content,
    );
    expect(staleCalls.length).toBeGreaterThan(0);
    expect(
      staleCalls.every(([, context]) => context.isStreaming === false),
    ).toBe(true);
    expect(transformMarkdown).toHaveBeenCalledWith('Live answer', {
      source: 'assistant',
      isStreaming: true,
    });
    expect(container.textContent).toContain('citation settled');
    expect(container.textContent).toContain('citation pending');
  });

  it.each(['assistant', 'thinking', 'tool_group'] as const)(
    'keeps a %s row streaming when it was not stale at idle',
    (role) => {
      const { transformMarkdown, render } = mountTranscript(role, false);
      render(false);

      // The same row later goes live; never having been latched, it must not
      // be force-settled.
      // 同じ行が後でライブ（ストリーミング中）になる。一度もラッチされていないので、
      // 強制的に確定扱いにしてはならない。
      render(true, [
        { id: 'prompt', role: 'user', content: 'Question' },
        messageFor(role, true),
      ]);
      expect(transformMarkdown).toHaveBeenLastCalledWith(content, {
        source: markdownSource(role),
        isStreaming: true,
      });
    },
  );

  it.each(['assistant', 'thinking', 'tool_group'] as const)(
    'releases a settled %s row whose content grows while responding',
    (role) => {
      // A genuinely live row caught in a false-idle window (e.g. the
      // failed-prompt-retry suppression window) gets latched; it must stream
      // again as soon as its content moves past the settle point.
      // 本当にライブな行が「偽のアイドル期間」（例: 失敗したプロンプトの再試行中に応答状態を
      // 抑制している期間）に捕まるとラッチされてしまう。その行は、内容が確定時点より先に
      // 伸びた時点ですぐ再びストリーミング表示に戻らなければならない。
      // 【補足】ラッチは「ID → 確定時の内容」を記録しているため、内容が変わればラッチ対象外になる仕組み。
      const prompt: Message = {
        id: 'prompt',
        role: 'user',
        content: 'Question',
      };
      const stale = messageFor(role, true);
      const { transformMarkdown, render } = mountMessages([prompt, stale]);
      render(false);
      expect(transformMarkdown).toHaveBeenLastCalledWith(content, {
        source: markdownSource(role),
        isStreaming: false,
      });

      const grown =
        role === 'tool_group'
          ? ({
              ...stale,
              thoughts: [{ content: `${content} more`, isStreaming: true }],
            } as Message)
          : ({
              ...stale,
              content: `${content} more`,
              isStreaming: true,
            } as Message);
      render(true, [prompt, grown]);
      expect(transformMarkdown).toHaveBeenLastCalledWith(`${content} more`, {
        source: markdownSource(role),
        isStreaming: true,
      });
    },
  );

  // 【補足】メッセージ ID は投影（projection）ごとの連番なので、トランスクリプト再読み込みで
  // 同じ ID が別の行を指すことがある。内容が違えば別物と判断し、確定扱いにしないこと。
  it('does not settle a re-projected row that reuses a latched id', () => {
    const { transformMarkdown, render } = mountMessages([
      { id: 'user-3', role: 'user', content: 'Question' },
      {
        id: 'assistant-4',
        role: 'assistant',
        content: 'Old answer',
        isStreaming: true,
      },
    ]);
    render(false);
    expect(transformMarkdown).toHaveBeenLastCalledWith('Old answer', {
      source: 'assistant',
      isStreaming: false,
    });

    // A transcript reload re-derives the projection and rewinds the block
    // ordinal counter, so the same id now denotes a different, live row.
    // トランスクリプトの再読み込みで投影が作り直され、ブロックの連番カウンタも巻き戻るため、
    // 同じ ID が今は別の（ライブな）行を指している。
    render(true, [
      { id: 'user-1', role: 'user', content: 'Question' },
      {
        id: 'assistant-4',
        role: 'assistant',
        content: 'Live answer streaming now',
        isStreaming: true,
      },
    ]);
    expect(transformMarkdown).toHaveBeenLastCalledWith(
      'Live answer streaming now',
      { source: 'assistant', isStreaming: true },
    );
  });

  // 【補足】ID も内容も一致していても、sessionKey が異なるなら別セッションのラッチは使わないこと
  // （セッション切り替え直後に新セッションのライブ行が誤って確定表示されるのを防ぐ）。
  it('ignores the settled latch of another session', () => {
    const { transformMarkdown, render } = mountMessages([
      { id: 'user-3', role: 'user', content: 'Question' },
      {
        id: 'assistant-4',
        role: 'assistant',
        content: 'Same words',
        isStreaming: true,
      },
    ]);
    render(false, undefined, { sessionKey: 'A' });
    expect(transformMarkdown).toHaveBeenLastCalledWith('Same words', {
      source: 'assistant',
      isStreaming: false,
    });

    // Session B's first commit reuses the block ordinal for a live row whose
    // content happens to match the settled stale row's.
    // セッション B の最初のコミットが、同じブロック連番をライブ行に再利用し、
    // しかもその内容がたまたま確定済みの古い行と一致している。
    render(
      true,
      [
        { id: 'user-1', role: 'user', content: 'Question' },
        {
          id: 'assistant-4',
          role: 'assistant',
          content: 'Same words',
          isStreaming: true,
        },
      ],
      { sessionKey: 'B' },
    );
    expect(transformMarkdown).toHaveBeenLastCalledWith('Same words', {
      source: 'assistant',
      isStreaming: true,
    });
  });

  // 【補足】トランスクリプトが空になった（クリア/再構築）らラッチも破棄されること。
  it('clears the settled latch when the transcript empties', () => {
    const { transformMarkdown, render } = mountMessages([
      { id: 'user-3', role: 'user', content: 'Question' },
      {
        id: 'assistant-4',
        role: 'assistant',
        content: 'Same words',
        isStreaming: true,
      },
    ]);
    render(false);
    render(false, []);

    // The rebuilt projection reuses the block ordinal for a row whose content
    // happens to match.
    // 作り直された投影がブロック連番を再利用し、その行の内容がたまたま一致している。
    render(true, [
      { id: 'user-1', role: 'user', content: 'Question' },
      {
        id: 'assistant-4',
        role: 'assistant',
        content: 'Same words',
        isStreaming: true,
      },
    ]);
    expect(transformMarkdown).toHaveBeenLastCalledWith('Same words', {
      source: 'assistant',
      isStreaming: true,
    });
  });

  // 【補足】React の並行レンダリング（Concurrent Rendering）では、描画関数が実行されても
  // DOM へコミットされずに破棄されることがある。MessageList は描画中のラッチ書き込みを
  // pending 用 ref に入れ、コミット後にだけ確定 ref へ昇格させる設計。ここでは
  //   1. startTransition + 永遠に解決しない Promise を throw する <Suspend /> で
  //      「アイドル描画が走ったがコミットされない」状況を作り、
  //   2. その後の応答中のコミットで、破棄された描画のラッチが昇格されていない（= live 行が
  //      確定扱いされていない）ことを確認する。
  it('does not promote a latch written by an abandoned idle render', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const transformMarkdown = vi.fn(
      (_content: string, context: MarkdownRenderContext) =>
        context.isStreaming ? 'citation pending' : 'citation settled',
    );
    const prompt: Message = { id: 'prompt', role: 'user', content: 'Question' };
    const stale: Message = {
      id: 'stale',
      role: 'assistant',
      content: 'Stale answer',
      isStreaming: true,
    };
    const live: Message = {
      id: 'live',
      role: 'assistant',
      content: 'Live one',
      isStreaming: true,
    };
    const never = new Promise<void>(() => {});
    const Suspend = () => {
      throw never;
    };
    // The Suspense boundary must be part of every render so the transition
    // render is abandoned rather than committed as a remount.
    // Suspense 境界は毎回の描画に含めておく必要がある。そうしないとトランジション描画が
    // 破棄されず、再マウントとしてコミットされてしまう。
    const render = (
      isResponding: boolean,
      messages: Message[],
      suspend = false,
    ) => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider
              value={{ markdown: { transformMarkdown } }}
            >
              <TranscriptRenderModeProvider value="document">
                <Suspense fallback={null}>
                  <MessageList
                    messages={messages}
                    pendingApproval={null}
                    isResponding={isResponding}
                  />
                  {suspend ? <Suspend /> : null}
                </Suspense>
              </TranscriptRenderModeProvider>
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };
    render(false, [prompt, stale]);
    expect(transformMarkdown).toHaveBeenLastCalledWith('Stale answer', {
      source: 'assistant',
      isStreaming: false,
    });

    // An idle render that never commits latches the live row in the pending
    // ref; the next committed (responding) render must not promote it.
    // コミットされないアイドル描画が、ライブ行を pending 側の ref にラッチしてしまう。
    // 次にコミットされる（応答中の）描画は、それを確定側へ昇格させてはならない。
    await act(async () => {
      startTransition(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider
              value={{ markdown: { transformMarkdown } }}
            >
              <TranscriptRenderModeProvider value="document">
                <Suspense fallback={null}>
                  <MessageList
                    messages={[prompt, stale, live]}
                    pendingApproval={null}
                    isResponding={false}
                  />
                  <Suspend />
                </Suspense>
              </TranscriptRenderModeProvider>
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
      await Promise.resolve();
    });

    const abandonedCalls = transformMarkdown.mock.calls.length;
    render(true, [prompt, stale, live]);
    render(true, [prompt, stale, { ...live }]);
    const committedCalls = transformMarkdown.mock.calls.slice(abandonedCalls);
    // The abandoned render never committed: the first committed idle render's
    // latch still settles the stale row.
    // 破棄された描画は一度もコミットされていない。最初にコミットされたアイドル描画のラッチは
    // 引き続き古い行を確定させている。
    const staleCalls = committedCalls.filter(
      ([text]) => text === 'Stale answer',
    );
    expect(staleCalls.length).toBeGreaterThan(0);
    expect(
      staleCalls.every(([, context]) => context.isStreaming === false),
    ).toBe(true);
    const liveCalls = committedCalls.filter(([text]) => text === 'Live one');
    expect(liveCalls.length).toBeGreaterThan(0);
    expect(liveCalls.every(([, context]) => context.isStreaming === true)).toBe(
      true,
    );
  });

  // 【補足】以下はコンパクトモード（ツール呼び出しと思考を 1 行に集約表示するモード）での検証。
  // 集約された思考の内容だけが変わる更新（ストリーミング末尾の高速パス）でも、アイドルなら確定表示のままであること。
  it('settles a compact aggregated thought across idle content-only ticks', () => {
    const prompt: Message = { id: 'prompt', role: 'user', content: 'Question' };
    const tools: Message = {
      id: 'g1',
      role: 'tool_group',
      tools: [{ callId: 'call-g1', toolName: 'Read', status: 'completed' }],
    };
    const thought: Message = {
      id: 't1',
      role: 'thinking',
      content: 'plan',
      isStreaming: true,
      timestamp: 1_001,
    };
    const { transformMarkdown, render } = mountMessages([
      prompt,
      tools,
      thought,
    ]);
    render(false, undefined, { compactMode: true });
    expect(transformMarkdown).toHaveBeenLastCalledWith('plan', {
      source: 'thinking',
      isStreaming: false,
    });

    render(false, [prompt, tools, { ...thought, content: 'plan delta' }], {
      compactMode: true,
    });
    expect(transformMarkdown).toHaveBeenLastCalledWith('plan delta', {
      source: 'thinking',
      isStreaming: false,
    });
  });

  // 【補足】権限承認待ち（pendingApproval）があると集約行は強制展開され、思考行が単独行として
  // 出し直される。集約 → 展開 → 再集約のどの段階でも確定表示が保たれること
  // （実装側は集約グループの ID と先頭メンバーの ID の両方をラッチしている）。
  it('keeps a settled compact thought settled when a pending approval force-expands its run', () => {
    const prompt: Message = { id: 'prompt', role: 'user', content: 'Question' };
    const thought: Message = {
      id: 't1',
      role: 'thinking',
      content: 'plan',
      isStreaming: true,
    };
    const tools: Message = {
      id: 'g1',
      role: 'tool_group',
      tools: [{ callId: 'call-g1', toolName: 'Read', status: 'completed' }],
    };
    const approval: PermissionRequest = {
      id: 'perm-1',
      toolCallId: 'call-g1',
      content: [],
    };
    const { transformMarkdown, render } = mountMessages([
      prompt,
      thought,
      tools,
    ]);
    render(false, undefined, { compactMode: true });
    expect(transformMarkdown).toHaveBeenLastCalledWith('plan', {
      source: 'thinking',
      isStreaming: false,
    });

    // Responding while still aggregated: stays settled.
    // 集約されたまま応答中になる: 確定のまま。
    render(true, undefined, { compactMode: true });
    expect(transformMarkdown).toHaveBeenLastCalledWith('plan', {
      source: 'thinking',
      isStreaming: false,
    });

    // The approval force-expands the run; the thought re-emits standalone and
    // must stay settled.
    // 承認待ちが集約を強制展開する。思考は単独行として出し直されるが、確定のままでなければならない。
    render(true, undefined, { compactMode: true, pendingApproval: approval });
    expect(transformMarkdown).toHaveBeenLastCalledWith('plan', {
      source: 'thinking',
      isStreaming: false,
    });

    // The approval resolves; the run re-aggregates and stays settled.
    // 承認が解決すると再び集約され、確定のまま。
    render(true, undefined, { compactMode: true });
    expect(transformMarkdown).toHaveBeenLastCalledWith('plan', {
      source: 'thinking',
      isStreaming: false,
    });
  });

  // 【補足】逆方向: 単独行として確定した思考が、後から隣接したツールグループに集約されても確定のままであること。
  it('keeps a settled standalone thought settled when an adjoined tool group aggregates it', () => {
    const prompt: Message = { id: 'prompt', role: 'user', content: 'Question' };
    const thought: Message = {
      id: 't1',
      role: 'thinking',
      content: 'plan',
      isStreaming: true,
    };
    const tools: Message = {
      id: 'g1',
      role: 'tool_group',
      tools: [{ callId: 'call-g1', toolName: 'Read', status: 'completed' }],
    };
    const { transformMarkdown, render } = mountMessages([prompt, thought]);
    render(false, undefined, { compactMode: true });
    expect(transformMarkdown).toHaveBeenLastCalledWith('plan', {
      source: 'thinking',
      isStreaming: false,
    });

    render(true, [prompt, thought, tools], { compactMode: true });
    expect(transformMarkdown).toHaveBeenLastCalledWith('plan', {
      source: 'thinking',
      isStreaming: false,
    });
  });

  // 【補足】確定済みの集約行に新しいライブ思考が合流しても、そのライブ思考はストリーミング表示されること
  // （ラッチが集約グループ全体を一律に確定させてしまわないことの確認）。
  it('lets a genuinely live thought stream when it adjoins a settled compact run', () => {
    const prompt: Message = { id: 'prompt', role: 'user', content: 'Question' };
    const thought: Message = {
      id: 't1',
      role: 'thinking',
      content: 'plan',
      isStreaming: true,
    };
    const tools: Message = {
      id: 'g1',
      role: 'tool_group',
      tools: [{ callId: 'call-g1', toolName: 'Read', status: 'completed' }],
    };
    const liveThought: Message = {
      id: 't2',
      role: 'thinking',
      content: 'live thought',
      isStreaming: true,
    };
    const { transformMarkdown, render } = mountMessages([
      prompt,
      thought,
      tools,
    ]);
    render(false, undefined, { compactMode: true });
    expect(transformMarkdown).toHaveBeenLastCalledWith('plan', {
      source: 'thinking',
      isStreaming: false,
    });

    // A continuation turn's thinking folds into the same aggregated run; its
    // content never sat in the latch, so it must keep streaming.
    // 継続ターンの thinking が同じ集約行に折り込まれる。その内容は一度もラッチに入っていないので、
    // ストリーミングし続けなければならない。
    render(true, [prompt, thought, tools, liveThought], {
      compactMode: true,
    });
    const liveCalls = transformMarkdown.mock.calls.filter(
      ([text]) => text === 'live thought',
    );
    expect(liveCalls.length).toBeGreaterThan(0);
    expect(liveCalls.every(([, context]) => context.isStreaming === true)).toBe(
      true,
    );
  });
});
