// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { TurnCallsProvider } from '../turnCallsContext';
import {
  WebShellCustomizationProvider,
  type WebShellAssistantTurnFooterRenderInfo,
  type WebShellCustomization,
} from '../customization';
import type { ACPToolCall, Message } from '../adapters/types';
import { summaryRunId } from './summaryRunId';
import messageStyles from './messages/AssistantMessage.module.css';
import timestampStyles from './MessageTimestamp.module.css';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';

// 【補足】このファイルの役割: 会話の 1 メッセージを描画する MessageItem（MessageItem.tsx）の DOM テスト。
// 各メッセージ本体（UserMessage / AssistantMessage / ToolGroup 等）はモックに置き換え、
// MessageItem 自身が担う「配線」だけを検証する。主な検証対象:
//   - ErrorBoundary による 1 メッセージ単位のエラー隔離（1 件が壊れても他は表示される）
//   - React.memo + 独自比較関数 areMessageItemPropsEqual() が、必要な変更（ツールの準備完了フラグ、
//     フッター情報、ファイル添付の中身など）では再描画し、中身が同じなら再描画を省くこと
//   - コンパクトモード時の余白、メッセージメニュー（編集・ツール呼び出し表示）の出し分け
// モックは描画時の props を captured に記録するので、「子にどんな props が渡ったか」を後から確認できる。
// ファイル名の .dom.test.tsx は jsdom で動かす DOM テストであることを示す命名と思われる【推測】。

// 【補足】CompactModeContext（コンパクト表示モードの Context）だけを持つ軽量モックに差し替える。
// 本物の WebShellContexts は多くの依存を引き込むため、テストに必要な Context だけを作り直している。
vi.mock('../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return { CompactModeContext: createContext(false) };
});

// Stub the message body components so MessageItem's own wiring — not the bodies
// — is under test. UserMessage/AssistantMessage throw on a sentinel so we can
// drive the message-level ErrorBoundary (the real one, imported below); the
// rest are inert. MessageTimestamp remains real to verify row spacing.
//
// 日本語
// メッセージ本体のコンポーネントをスタブに置き換え、本体ではなく MessageItem 自身の配線をテスト対象にする。
// UserMessage / AssistantMessage は内容に目印（sentinel、ここでは '__BOOM__'）があると例外を投げるので、
// メッセージ単位の ErrorBoundary（本物。下で import される）を動かせる。それ以外のスタブは何もしない。
// MessageTimestamp は行間（row spacing）を検証するため本物のままにする。
// 【補足】captured は UserMessage スタブの描画回数（userRenderCount）と直近の props を記録する箱。
// 描画回数で「memo により再描画がスキップされたか」を、props で「更新が子まで届いたか」を検証する。
const captured = vi.hoisted(() => ({
  userRenderCount: 0,
  userMessageProps: null as null | {
    source?: string;
    images?: Array<{
      data: string;
      mimeType: string;
      attachmentId?: string;
    }>;
    files?: Array<{
      name: string;
      mimeType: string;
      data?: Blob;
      text?: string;
      attachmentId?: string;
    }>;
    editing?: boolean;
    submittingEdit?: boolean;
  },
}));

// 【補足】UserMessage スタブ: '__BOOM__' を含むと例外、それ以外は描画回数と props を記録して内容を表示する。
// 編集モード（editing=true）のときは「submit」ボタンを出し、押すと onEditSubmit(現在の内容) を呼ぶ。
vi.mock('./messages/UserMessage', async () => {
  const React = await import('react');
  return {
    UserMessage: (props: {
      content: string;
      source?: string;
      images?: Array<{
        data: string;
        mimeType: string;
        attachmentId?: string;
      }>;
      files?: Array<{
        name: string;
        mimeType: string;
        data?: Blob;
        text?: string;
        attachmentId?: string;
      }>;
      editing?: boolean;
      submittingEdit?: boolean;
      onEditSubmit?: (content: string) => void;
    }) => {
      if (props.content.includes('__BOOM__')) throw new Error('user boom');
      captured.userRenderCount += 1;
      captured.userMessageProps = props;
      return React.createElement(
        'div',
        { 'data-testid': 'user-ok' },
        props.content,
        props.editing
          ? React.createElement(
              'button',
              {
                'data-testid': 'edit-submit',
                onClick: () => props.onEditSubmit?.(props.content),
                type: 'button',
              },
              'submit',
            )
          : null,
      );
    },
  };
});
// 【補足】AssistantMessage スタブ: '__BOOM__' で例外。カスタマイズ（WebShellCustomization）の
// renderAssistantTurnFooter が渡されていればフッターを描画し、footerAlwaysVisible はクラス名で表す。
// ThinkingMessage スタブは generateContent（生成関数）が渡されたかを data 属性で示す。
vi.mock('./messages/AssistantMessage', async () => {
  const React = await import('react');
  const { useWebShellCustomization } = await import('../customization');
  return {
    AssistantMessage: ({
      content,
      customFooterInfo,
      onBranchSession,
      footerAlwaysVisible,
    }: {
      content: string;
      customFooterInfo?: WebShellAssistantTurnFooterRenderInfo;
      onBranchSession?: () => void | Promise<void>;
      footerAlwaysVisible?: boolean;
    }) => {
      if (content.includes('__BOOM__')) throw new Error('assistant boom');
      const { renderAssistantTurnFooter } = useWebShellCustomization();
      const customFooter = customFooterInfo
        ? renderAssistantTurnFooter?.(customFooterInfo)
        : undefined;
      return React.createElement(
        'div',
        { 'data-testid': 'assistant-ok' },
        content,
        customFooter,
        React.createElement('div', {
          'data-testid': 'assistant-footer-visibility',
          className: footerAlwaysVisible
            ? messageStyles.messageFooterVisible
            : undefined,
        }),
        onBranchSession
          ? React.createElement(
              'button',
              {
                'data-testid': 'assistant-branch',
                onClick: () => void onBranchSession(),
              },
              'branch',
            )
          : null,
      );
    },
    ThinkingMessage: ({ generateContent }: { generateContent?: unknown }) =>
      React.createElement('div', {
        'data-testid': 'thinking',
        'data-has-generator': generateContent !== undefined ? 'true' : 'false',
      }),
  };
});
vi.mock('./messages/SystemMessage', () => ({ SystemMessage: () => null }));
// 【補足】ToolGroup スタブ: compactSummary（集約表示か）と、先頭ツール（入れ子なら先頭の subTools）の
// subagentSessionReady（サブエージェントのセッション準備完了フラグ）を data 属性に出す。
vi.mock('./messages/ToolGroup', async () => {
  const React = await import('react');
  return {
    ToolGroup: ({
      compactSummary,
      tools,
    }: {
      compactSummary?: boolean;
      tools: ACPToolCall[];
    }) =>
      React.createElement('div', {
        'data-testid': 'tool-group',
        'data-compact-summary': String(compactSummary === true),
        'data-agent-ready': String(
          (tools[0]?.subTools?.[0] ?? tools[0])?.subagentSessionReady,
        ),
      }),
  };
});
vi.mock('./messages/PlanMessage', () => ({ PlanMessage: () => null }));
vi.mock('./messages/BtwMessage', () => ({ BtwMessage: () => null }));
vi.mock('./messages/UserShellMessage', () => ({
  UserShellMessage: () => null,
}));
vi.mock('./InsightProgress', () => ({ InsightProgress: () => null }));
vi.mock('./InsightReady', () => ({ InsightReady: () => null }));

// 【補足】モック登録後に動的 import（トップレベル await）で読み込み、モック済みの依存で MessageItem を使う。
const { MessageItem } = await import('./MessageItem');
const { CompactModeContext } = await import('../WebShellContexts');

// 【補足】React に act() を使うテスト環境であると伝えるフラグ。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】ErrorBoundary が出す英語のフォールバック文言（1 メッセージ分の代替表示）。
const RENDER_ERROR = 'This message could not be displayed.';

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】renderWithRoot は root も返すので、同じ root で root.render() し直して「props 更新」を再現できる
// （memo の比較関数を通るのはこの再描画時）。render は container だけ欲しい場合の簡易版。
function renderWithRoot(node: React.ReactNode): {
  root: Root;
  container: HTMLElement;
} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return { root, container };
}

function render(node: React.ReactNode): HTMLElement {
  return renderWithRoot(node).container;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

// 【補足】role ごとのテスト用 Message を作るファクトリ。Message は role で形が変わるユニオン型
// （判別可能ユニオン / discriminated union）なので、`as Message` で型を合わせている。
const userMsg = (id: string, content: string): Message =>
  ({ id, role: 'user', content, timestamp: 0 }) as Message;
const assistantMsg = (id: string, content: string): Message =>
  ({ id, role: 'assistant', content, timestamp: 0 }) as Message;
const thinkingMsg = (id: string, content: string): Message =>
  ({ id, role: 'thinking', content, timestamp: 0 }) as Message;
const toolMsg = (id: string): Message => ({
  id,
  role: 'tool_group',
  tools: [],
  timestamp: 0,
});

function item(message: Message) {
  return <MessageItem message={message} />;
}

// 【補足】サブエージェント（agent ツール）の subagentSessionReady だけが false→true に変わった場合でも、
// memo の比較関数がそれを変更とみなして ToolGroup を再描画することを検証する。
// nested=true はツールが親ツールの subTools に入れ子になっているケース。比較が入れ子まで見ていないと
// 準備完了が画面に反映されず、サブエージェントの詳細を開けないままになる。
it.each([false, true])(
  'propagates readiness-only changes with nested=%s',
  (nested) => {
    const agent: ACPToolCall = {
      callId: 'agent-1',
      toolName: 'agent',
      status: 'in_progress',
      subagentSessionReady: false,
    };
    const tools = nested
      ? [{ ...agent, callId: 'parent', subTools: [agent] }]
      : [agent];
    const message: Message = {
      id: 'agent-message',
      role: 'tool_group',
      tools,
      timestamp: 0,
    };
    const { root, container } = renderWithRoot(
      <I18nProvider language="en">{item(message)}</I18nProvider>,
    );
    expect(
      container
        .querySelector('[data-testid="tool-group"]')
        ?.getAttribute('data-agent-ready'),
    ).toBe('false');
    const readyAgent = { ...agent, subagentSessionReady: true };
    act(() =>
      root.render(
        <I18nProvider language="en">
          {item({
            ...message,
            tools: nested
              ? [{ ...tools[0], subTools: [readyAgent] }]
              : [readyAgent],
          })}
        </I18nProvider>,
      ),
    );
    expect(
      container
        .querySelector('[data-testid="tool-group"]')
        ?.getAttribute('data-agent-ready'),
    ).toBe('true');
  },
);

// 【補足】メッセージ単位のエラー隔離（ErrorBoundary）の検証。console.error をモックしているのは、
// React が捕捉した例外を console に出力してテストログが汚れるのを防ぐため。
describe('MessageItem error isolation', () => {
  it('renders a healthy message normally (no fallback)', () => {
    const container = render(
      <I18nProvider language="en">{item(userMsg('1', 'hello'))}</I18nProvider>,
    );
    expect(
      container.querySelector('[data-testid="user-ok"]')?.textContent,
    ).toBe('hello');
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('degrades a crashing message to an inline notice while a sibling survives', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const container = render(
      <I18nProvider language="en">
        {item(userMsg('ok', 'hello'))}
        {item(userMsg('bad', '__BOOM__'))}
      </I18nProvider>,
    );
    // The healthy sibling still renders — one bad message doesn't take down the
    // transcript.
    // 正常な隣のメッセージは描画され続ける — 1 件の不正なメッセージでトランスクリプト全体が落ちることはない。
    expect(
      container.querySelector('[data-testid="user-ok"]')?.textContent,
    ).toBe('hello');
    // The crashing message degrades to the localized inline notice.
    // 例外を投げたメッセージは、ローカライズされたインラインの通知表示に置き換わる。
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      RENDER_ERROR,
    );
  });

  // 【補足】フォールバック表示の位置は元のメッセージに合わせる: ユーザー発言は右寄せ、アシスタントは左寄せ。
  it('right-aligns the fallback for a user message', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const container = render(
      <I18nProvider language="en">
        {item(userMsg('1', '__BOOM__'))}
      </I18nProvider>,
    );
    const alert = container.querySelector('[role="alert"]') as HTMLElement;
    expect(alert).not.toBeNull();
    expect(alert.style.justifyContent).toBe('flex-end');
  });

  it('left-aligns the fallback for an assistant message', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const container = render(
      <I18nProvider language="en">
        {item(assistantMsg('1', '__BOOM__'))}
      </I18nProvider>,
    );
    const alert = container.querySelector('[role="alert"]') as HTMLElement;
    expect(alert).not.toBeNull();
    expect(alert.style.justifyContent).toBe('flex-start');
  });
});

describe('MessageItem selectable wrapper', () => {
  it('keeps the user-selectable wrapper out of layout via display: contents', () => {
    // The wrapper only exists to carry the `data-user-selectable` CSS marker
    // (standalone.css re-enables text selection through it). It must NOT
    // generate a layout box: several parents are flex containers whose item
    // used to be the message body itself — a plain div here becomes the flex
    // item instead and shrinks to content width, squeezing the user chat
    // bubble (max-width: 80% of the shrunken wrapper) so even short messages
    // wrap mid-word.
    //
    // 日本語
    // このラッパーは CSS 用の目印 `data-user-selectable` を付けるためだけに存在する（standalone.css が
    // これを手掛かりにテキスト選択を再び有効にする）。レイアウト上の箱を生成してはならない: 親の中には
    // flex コンテナがいくつもあり、以前はメッセージ本体がその flex アイテムだった。ここが普通の div だと
    // 代わりにラッパーが flex アイテムになり内容幅まで縮むため、ユーザーの吹き出し（縮んだラッパーに対する
    // max-width: 80%）が押し潰され、短いメッセージでも単語の途中で折り返してしまう。
    // 【補足】display: contents は「自分自身の箱を作らず、子要素を親の直接の子のように配置させる」CSS 指定。
    const container = render(
      <I18nProvider language="en">{item(userMsg('1', 'hello'))}</I18nProvider>,
    );
    const wrapper = container.querySelector(
      '[data-user-selectable]',
    ) as HTMLElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper.style.display).toBe('contents');
    // The message body renders inside the wrapper, so the CSS descendant
    // selector `[data-user-selectable] *` still re-enables selection.
    // メッセージ本体はラッパーの内側に描画されるので、CSS の子孫セレクター
    // `[data-user-selectable] *` は引き続きテキスト選択を有効にできる。
    expect(wrapper.querySelector('[data-testid="user-ok"]')).not.toBeNull();
  });
});

// 【補足】コンパクトモード（連続するツール呼び出しを 1 行に集約する表示）に関する検証。
describe('MessageItem tool group spacing', () => {
  // 【補足】MessageList.tsx の mergeCompactToolGroups が作る合成 ID（summaryRunId() による 'summary-' 接頭辞）を
  // 持つグループだけを集約サマリー（compactSummary=true）として扱い、通常の ID は扱わないことを確認する。
  it('marks only synthetic groups as compact summaries', () => {
    const synthetic = render(
      <I18nProvider language="en">
        <CompactModeContext.Provider value={true}>
          {item(toolMsg(summaryRunId('agent-1')))}
        </CompactModeContext.Provider>
      </I18nProvider>,
    );
    const regular = render(
      <I18nProvider language="en">
        <CompactModeContext.Provider value={true}>
          {item(toolMsg('agent-1'))}
        </CompactModeContext.Provider>
      </I18nProvider>,
    );

    expect(
      synthetic
        .querySelector('[data-testid="tool-group"]')
        ?.getAttribute('data-compact-summary'),
    ).toBe('true');
    expect(
      regular
        .querySelector('[data-testid="tool-group"]')
        ?.getAttribute('data-compact-summary'),
    ).toBe('false');
  });

  // 【補足】ツールグループ用の広い行間クラス（toolGroupSpacing）は「コンパクトモードかつ tool_group」の
  // ときだけ付く。通常モードのツール、コンパクトモードのアシスタント発言、Provider 無し（既定値）には付かない。
  it('uses larger row spacing only in compact mode', () => {
    const compact = render(
      <I18nProvider language="en">
        <CompactModeContext.Provider value={true}>
          {item(toolMsg('compact'))}
        </CompactModeContext.Provider>
      </I18nProvider>,
    );
    const regular = render(
      <I18nProvider language="en">
        <CompactModeContext.Provider value={false}>
          {item(toolMsg('regular'))}
        </CompactModeContext.Provider>
      </I18nProvider>,
    );
    const compactAssistant = render(
      <I18nProvider language="en">
        <CompactModeContext.Provider value={true}>
          {item(assistantMsg('assistant', 'answer'))}
        </CompactModeContext.Provider>
      </I18nProvider>,
    );
    const defaultTool = render(
      <I18nProvider language="en">{item(toolMsg('default'))}</I18nProvider>,
    );

    expect(compact.firstElementChild?.classList).toContain(
      timestampStyles.toolGroupSpacing,
    );
    for (const container of [regular, compactAssistant, defaultTool]) {
      expect(container.firstElementChild?.classList).not.toContain(
        timestampStyles.toolGroupSpacing,
      );
    }
  });
});

describe('MessageItem generation updates', () => {
  // 【補足】同じ thinking メッセージでも、後から generateContent（非同期ジェネレーター関数）が渡されたら
  // memo に再描画をスキップさせず、ThinkingMessage に届くことを確認する。
  // `async function* () {}` は何も yield しない空の非同期ジェネレーター（関数の有無だけを見るため中身は不要）。
  it('rerenders a thinking message when generation becomes available', () => {
    const message = thinkingMsg('1', 'reasoning');
    const { root, container } = renderWithRoot(
      <I18nProvider language="en">
        <MessageItem message={message} />
      </I18nProvider>,
    );
    expect(
      container
        .querySelector('[data-testid="thinking"]')
        ?.getAttribute('data-has-generator'),
    ).toBe('false');

    const generateContent = async function* () {};
    act(() =>
      root.render(
        <I18nProvider language="en">
          <MessageItem message={message} generateContent={generateContent} />
        </I18nProvider>,
      ),
    );
    expect(
      container
        .querySelector('[data-testid="thinking"]')
        ?.getAttribute('data-has-generator'),
    ).toBe('true');
  });
});

// 【補足】アシスタントのターン末尾フッター（埋め込み側が WebShellCustomization.renderAssistantTurnFooter で
// 独自描画できる拡張ポイント）の検証。customization / footerInfo はテスト用の値を作るヘルパー。
describe('MessageItem assistant turn footer', () => {
  const customization = (
    renderAssistantTurnFooter: WebShellCustomization['renderAssistantTurnFooter'],
  ): WebShellCustomization => ({ renderAssistantTurnFooter });
  const footerInfo = (
    turnId: string,
    messageId = '1',
  ): WebShellAssistantTurnFooterRenderInfo => ({
    turnId,
    message: {
      id: messageId,
      content: 'hello',
      isStreaming: false,
      timestamp: 0,
    },
  });

  // 【補足】assistantTurnFooterInfo がそのままレンダラーに渡り、その戻り値が描画されること。
  it('passes custom footer info to assistant messages', () => {
    const renderAssistantTurnFooter = vi.fn(({ turnId }) => (
      <div data-testid="assistant-footer">{turnId}</div>
    ));
    const container = render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider
          value={customization(renderAssistantTurnFooter)}
        >
          <MessageItem
            message={assistantMsg('1', 'hello')}
            assistantTurnFooterInfo={footerInfo('u1')}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(renderAssistantTurnFooter).toHaveBeenCalledWith(footerInfo('u1'));
    expect(
      container.querySelector('[data-testid="assistant-footer"]')?.textContent,
    ).toBe('u1');
  });

  // 【補足】メッセージ自体は同じで、フッター情報（turnId）だけが変わった場合も再描画されること。
  // memo の比較関数がフッター情報を見落とすと、古い turnId のフッターが残ってしまう。
  it('updates custom footer content when only footer info changes', () => {
    const message = assistantMsg('1', 'hello');
    const renderAssistantTurnFooter = vi.fn(({ turnId }) => (
      <div data-testid="assistant-footer">{turnId}</div>
    ));
    const value = customization(renderAssistantTurnFooter);
    const { root, container } = renderWithRoot(
      <I18nProvider language="en">
        <WebShellCustomizationProvider value={value}>
          <MessageItem
            message={message}
            assistantTurnFooterInfo={footerInfo('u1')}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(
      container.querySelector('[data-testid="assistant-footer"]')?.textContent,
    ).toBe('u1');

    act(() =>
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={value}>
            <MessageItem
              message={message}
              assistantTurnFooterInfo={footerInfo('u2')}
            />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      ),
    );

    expect(
      container.querySelector('[data-testid="assistant-footer"]')?.textContent,
    ).toBe('u2');
  });

  // 【補足】assistantFooterAlwaysVisible フラグだけを true→false に変えたとき、常時表示クラスが外れること。
  it('updates assistant footer visibility when only that flag changes', () => {
    const message = assistantMsg('1', 'hello');
    const tree = (assistantFooterAlwaysVisible: boolean) => (
      <I18nProvider language="en">
        <MessageItem
          message={message}
          showAssistantActions
          assistantFooterAlwaysVisible={assistantFooterAlwaysVisible}
        />
      </I18nProvider>
    );
    const { root, container } = renderWithRoot(tree(true));
    const footer = container.querySelector(
      '[data-testid="assistant-footer-visibility"]',
    )!;
    expect(footer.classList.contains(messageStyles.messageFooterVisible)).toBe(
      true,
    );

    act(() => root.render(tree(false)));

    const released = container.querySelector(
      '[data-testid="assistant-footer-visibility"]',
    )!;
    expect(released).not.toBeNull();
    expect(
      released.classList.contains(messageStyles.messageFooterVisible),
    ).toBe(false);
  });

  // 【補足】埋め込み側が渡したフッターレンダラーが例外を投げても、ErrorBoundary で通知表示に置き換わること。
  // 外部コードの不具合で会話画面全体が落ちないようにするため。
  it('degrades a crashing custom footer renderer to an inline notice', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const renderAssistantTurnFooter = vi.fn(() => {
      throw new Error('footer boom');
    });

    const container = render(
      <I18nProvider language="en">
        <WebShellCustomizationProvider
          value={customization(renderAssistantTurnFooter)}
        >
          <MessageItem
            message={assistantMsg('1', 'hello')}
            assistantTurnFooterInfo={footerInfo('u1')}
          />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      RENDER_ERROR,
    );
  });
});

// 【補足】バックグラウンドタスクの通知（system メッセージ）が連続する場合の表示検証。
// interactive モードではタイムスタンプ行（row クラス）で包み、document モード（静的な文書表示）では包まない。
// どちらでもテキスト選択用ラッパーは 2 つあり、ホバー時刻表示（aria-hidden の span）は出さないことを確認する。
describe('MessageItem background notification spacing', () => {
  it.each(['interactive', 'document'] as const)(
    'keeps consecutive notification rows without hover times in %s mode',
    (mode) => {
      const messages = [
        'background_task_completed',
        'background_notification_turn_started',
      ].map((source) => ({
        id: source,
        role: 'system' as const,
        content: 'Background task',
        timestamp: Date.now(),
        source,
      }));
      const container = render(
        <I18nProvider language="en">
          <TranscriptRenderModeProvider value={mode}>
            {messages.map((message) => (
              <MessageItem key={message.id} message={message} />
            ))}
          </TranscriptRenderModeProvider>
        </I18nProvider>,
      );
      const rows = Array.from(container.children).filter((element) =>
        element.classList.contains(timestampStyles.row),
      );
      expect(rows).toHaveLength(mode === 'interactive' ? 2 : 0);
      expect(container.querySelectorAll('[data-user-selectable]')).toHaveLength(
        2,
      );
      expect(container.querySelector('span[aria-hidden="true"]')).toBeNull();
    },
  );
});

// 【補足】メッセージの「その他の操作」メニューを開くヘルパー。Radix のドロップダウンは jsdom で
// click より keydown（ArrowDown）の方が確実に開くため、キーイベントを送っている【推測】。
// messageMenuItem はポータル（document 直下）に描画されたメニュー項目を表示文字列で探す。
function openMessageMenu(container: HTMLElement) {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="More message actions"]',
  );
  expect(trigger).not.toBeNull();
  act(() => {
    trigger!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }),
    );
  });
}

function messageMenuItem(label: string) {
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (element) => element.textContent === label,
  );
}

// 【補足】ユーザー発言のインライン編集（メニューの「Edit message」→ 編集 → 再送信）の検証。
// onSubmitUserMessageEdit が true（再送信を受理）なら編集を閉じ、false（拒否）なら開いたままにする。
describe('MessageItem inline message editing', () => {
  function renderEditableUserMessage(
    onSubmitUserMessageEdit: (content: string) => boolean | Promise<boolean>,
  ): HTMLElement {
    return render(
      <I18nProvider language="en">
        <MessageItem
          message={userMsg('u1', 'hello')}
          onEditUserMessage={() => undefined}
          onSubmitUserMessageEdit={onSubmitUserMessageEdit}
        />
      </I18nProvider>,
    );
  }

  it('closes the editor once the resend is accepted', async () => {
    const onSubmitUserMessageEdit = vi.fn().mockResolvedValue(true);
    const container = renderEditableUserMessage(onSubmitUserMessageEdit);

    openMessageMenu(container);
    act(() => messageMenuItem('Edit message')!.click());
    expect(captured.userMessageProps?.editing).toBe(true);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="edit-submit"]')
        ?.click();
      await Promise.resolve();
    });

    expect(onSubmitUserMessageEdit).toHaveBeenCalledWith('hello');
    expect(captured.userMessageProps?.editing).toBe(false);
  });

  it('keeps the editor open when the resend is refused', async () => {
    const onSubmitUserMessageEdit = vi.fn().mockResolvedValue(false);
    const container = renderEditableUserMessage(onSubmitUserMessageEdit);

    openMessageMenu(container);
    act(() => messageMenuItem('Edit message')!.click());

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="edit-submit"]')
        ?.click();
      await Promise.resolve();
    });

    // The refusal must not drop the user's text on the floor.
    // 再送信を拒否されても、ユーザーが入力したテキストを捨ててはならない（編集を開いたまま、送信中表示も解除）。
    expect(captured.userMessageProps?.editing).toBe(true);
    expect(captured.userMessageProps?.submittingEdit).toBe(false);
  });
});

// 【補足】メニューの「View tool calls（このターンのツール呼び出し一覧）」は、ターンの起点になる
// プロンプト（通常入力・cron による定期実行）にだけ出す。ゴール機能が内部で送る継続プロンプト
// （goal_runtime / goal_control）や、内容が空のメッセージには出さない。各行は [source, content, 表示されるか]。
it.each([
  [undefined, 'ordinary prompt', true],
  ['cron', 'scheduled prompt', true],
  ['goal_runtime', 'continue goal', false],
  ['goal_control', 'goal card', false],
  ['cron', '', false],
] as const)(
  'exposes Tool calls only for a navigation prompt (%s)',
  (source, content, visible) => {
    const onOpen = vi.fn();
    const view = render(
      <I18nProvider language="en">
        <TurnCallsProvider onOpen={onOpen}>
          <MessageItem
            message={{
              id: 'prompt',
              role: 'user',
              content,
              timestamp: 0,
              ...(source ? { source } : {}),
            }}
          />
        </TurnCallsProvider>
      </I18nProvider>,
    );
    if (visible) openMessageMenu(view);
    const entry = messageMenuItem('View tool calls');
    expect(Boolean(entry)).toBe(visible);
    if (entry) {
      act(() => entry.click());
      expect(onOpen).toHaveBeenCalledWith('prompt');
    }
  },
);

// 【補足】同じ内容のメッセージに後から source が付いた（goal_runtime と判明した）場合、memo を越えて
// 再描画され、「View tool calls」が消えることを検証する。
it('updates the Tool calls entry when the user message source is filled in', () => {
  const onOpen = vi.fn();
  const row = (source?: string) => (
    <I18nProvider language="en">
      <TurnCallsProvider onOpen={onOpen}>
        <MessageItem
          message={{
            id: 'prompt',
            role: 'user',
            content: 'Same text',
            timestamp: 0,
            source,
          }}
        />
      </TurnCallsProvider>
    </I18nProvider>
  );
  const { root, container } = renderWithRoot(row());
  openMessageMenu(container);
  expect(messageMenuItem('View tool calls')).toBeDefined();
  act(() => root.render(row('goal_runtime')));
  expect(messageMenuItem('View tool calls')).toBeUndefined();
});

// 【補足】以下は memo の比較関数（areMessagesEqual / stableFilesEqual 等）がユーザー発言の変更を
// 正しく判定するかの検証群。まず source（自動実行の種類: cron / loop 等）の変化が UserMessage に届くこと。
it('forwards automatic source updates to UserMessage', () => {
  const row = (source?: string) => (
    <MessageItem
      message={{
        id: 'automatic-prompt',
        role: 'user',
        content: 'Same automatic text',
        timestamp: 0,
        source,
      }}
    />
  );
  const { root } = renderWithRoot(row());
  expect(captured.userMessageProps?.source).toBeUndefined();
  act(() => root.render(row('cron')));
  expect(captured.userMessageProps?.source).toBe('cron');
  act(() => root.render(row('loop')));
  expect(captured.userMessageProps?.source).toBe('loop');
  act(() => root.render(row()));
  expect(captured.userMessageProps?.source).toBeUndefined();
});

// 【補足】本文は同じで添付ファイルの数だけが変わった場合に再描画されること。
it('re-renders when only user-message files change', () => {
  const files = [
    { name: 'first.txt', mimeType: 'text/plain', text: 'first' },
    { name: 'second.txt', mimeType: 'text/plain', text: 'second' },
  ];
  const row = (update: typeof files) => (
    <MessageItem
      message={{
        id: 'file-update',
        role: 'user',
        content: 'Same prompt',
        timestamp: 0,
        source: 'cron',
        files: update,
      }}
    />
  );
  const { root } = renderWithRoot(row(files.slice(0, 1)));
  expect(captured.userMessageProps?.files).toEqual(files.slice(0, 1));
  act(() => root.render(row(files)));
  expect(captured.userMessageProps?.files).toEqual(files);
});

// 【補足】逆に、配列やオブジェクトが新しく作り直されただけ（参照は違うが中身は同じ）なら再描画しないこと。
// ストリーミング中は状態更新のたびに配列が作り直されるため、参照比較だけだと無駄な再描画が大量に起きる。
// userRenderCount が増えていないことで再描画のスキップを確認する。
it('skips a structurally identical, newly allocated attachment array', () => {
  const file = {
    name: 'first.txt',
    mimeType: 'text/plain',
    text: 'same content',
    attachmentId: 'same-attachment',
    data: new Blob(['same bytes'], { type: 'text/plain' }),
  };
  const row = (files: Array<typeof file>) => (
    <MessageItem
      message={{
        id: 'same-files',
        role: 'user',
        content: 'Same prompt',
        timestamp: 0,
        source: 'cron',
        files,
      }}
    />
  );
  const { root } = renderWithRoot(row([file]));
  const renderCount = captured.userRenderCount;
  act(() => root.render(row([{ ...file }])));
  expect(captured.userRenderCount).toBe(renderCount);
});

// 【補足】添付ファイル数は同じで、1 つのフィールドだけが変わった場合に必ず再描画されること（フィールドごとに実行）。
// data（Blob）は中身が同じでも別インスタンスなら変更とみなし、新しい Blob が参照ごと渡ること（toBe）まで確認する。
it.each(['name', 'mimeType', 'text', 'attachmentId', 'data'])(
  'forwards a same-count file update to its %s field',
  (field) => {
    const originalBlob = new Blob(['same bytes'], { type: 'text/plain' });
    const baseFile = {
      name: 'first.txt',
      mimeType: 'text/plain',
      attachmentId: 'attachment-one',
      text: 'first version',
      data: originalBlob,
    };
    const updatedFile = { ...baseFile };
    if (field === 'name') updatedFile.name = 'renamed.txt';
    if (field === 'mimeType') updatedFile.mimeType = 'text/markdown';
    if (field === 'text') updatedFile.text = 'second version';
    if (field === 'attachmentId') updatedFile.attachmentId = 'attachment-two';
    const row = (files: Array<typeof baseFile>) => (
      <MessageItem
        message={{
          id: 'same-file-update',
          role: 'user',
          content: 'Same prompt',
          timestamp: 0,
          source: 'cron',
          files,
        }}
      />
    );
    if (field === 'data') {
      updatedFile.data = new Blob(['same bytes'], { type: 'text/plain' });
    }
    const { root } = renderWithRoot(row([baseFile]));
    expect(captured.userMessageProps?.files).toEqual([baseFile]);
    act(() => root.render(row([updatedFile])));
    expect(captured.userMessageProps?.files).toEqual([updatedFile]);
    expect(captured.userMessageProps?.files?.[0]?.data).toBe(updatedFile.data);
  },
);

// 【補足】画像データが同じでも attachmentId（添付の参照 ID）が後から付いた場合は再描画され、
// 新しい ID が UserMessage に届くこと（描画回数がちょうど 1 増える）。
it('forwards a same-data image attachment ID update', () => {
  const image = { data: 'same-image-data', mimeType: 'image/png' };
  const updatedImage = { ...image, attachmentId: 'image-reference-2' };
  const row = (images: Array<typeof image & { attachmentId?: string }>) => (
    <MessageItem
      message={{
        id: 'same-image-update',
        role: 'user',
        content: 'Same image prompt',
        timestamp: 0,
        images,
      }}
    />
  );
  const { root } = renderWithRoot(row([image]));
  const renderCount = captured.userRenderCount;
  expect(captured.userMessageProps?.images?.[0]?.attachmentId).toBeUndefined();
  act(() => root.render(row([updatedImage])));
  expect(captured.userRenderCount).toBe(renderCount + 1);
  expect(captured.userMessageProps?.images?.[0]?.attachmentId).toBe(
    'image-reference-2',
  );
});
