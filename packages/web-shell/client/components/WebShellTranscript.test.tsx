// @vitest-environment jsdom
import { act, createContext, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types';
import { getTranslator } from '../i18n';
import { DAEMON_STATUS_CARD_RENDERERS } from './messages/daemon-status-cards';
import type { DaemonStatusCardRenderers } from './messages/daemon-status-cards-context';

// 【補足】このファイルの役割: 埋め込み用コンポーネント WebShellTranscript（client/components/WebShellTranscript.tsx）の
// 「契約（contract）」を検証する単体テスト。MessageList をモックに差し替え、WebShellTranscript が
// MessageList に何を渡し、どの Context（テーマ・言語・描画モード・カスタマイズ等）を用意するかを観測する。
// 主な観点:
// - ブロック → メッセージ変換と、読み取り専用の境界（ライブ操作用コールバックを渡さない）
// - 見た目のカスタマイズは通すが対話モードにはしないこと
// - document モード（印刷・文書向け）では仮想スクロール無効・全展開・安全なツール表示を使うこと
// - 内部の例外をルートのエラーバウンダリで受け止めること
// 実際の DOM 描画の結合テストは WebShellTranscript.dom.test.tsx 側にある。

// 【補足】モック MessageList が描画のたびに記録する観測値（props と、その時点で読める各 Context の値）。
interface Observation {
  props: Record<string, unknown> & { messages: Message[] };
  theme: string;
  language: string;
  renderMode: string;
  documentExpanded: boolean;
  compactMode: boolean;
  daemonStatusCards: DaemonStatusCardRenderers;
  customization: Record<string, unknown>;
}

// 【補足】モックとテストの共有状態（vi.mock の巻き上げに合わせて vi.hoisted で作る）。
// shouldThrow=true でモック MessageList に例外を投げさせ、エラーバウンダリを検証する。
const observed = vi.hoisted(() => ({
  values: [] as Observation[],
  shouldThrow: false,
}));

// 【補足】WebShellContexts を最小限の Context 群に置き換える。TODO 用の Provider は値をそのまま流すだけにし、
// CompactModeContext は既定 false。重い本物のモジュールを読み込まずに済ませるため。
vi.mock('../WebShellContexts', () => {
  const TodoTimelineContext = createContext(new Map());
  const TodoDetailContext = createContext(new Map());
  return {
    CompactModeContext: createContext(false),
    TodoDetailContext,
    TodoTimelineContext,
    TodoContextsProvider: ({
      timeline,
      details,
      children,
    }: {
      timeline?: Map<string, unknown>;
      details?: Map<string, unknown>;
      children?: ReactNode;
    }) => (
      <TodoTimelineContext.Provider value={timeline ?? new Map()}>
        <TodoDetailContext.Provider value={details ?? new Map()}>
          {children}
        </TodoDetailContext.Provider>
      </TodoTimelineContext.Provider>
    ),
  };
});

// 【補足】MessageList のモック。描画のたびに props と各 Context の値（テーマ、言語、描画モード、文書展開状態、
// コンパクトモード、デーモン状態カードのレンダラー、カスタマイズ設定）を observed.values へ追記する。
// ファクトリを async にして必要なモジュールを動的 import しているのは、vi.mock のファクトリが
// 巻き上げられて通常の import より先に評価されるため。
vi.mock('./MessageList', async () => {
  const React = await import('react');
  const { CompactModeContext } = await import('../WebShellContexts');
  const { useWebShellCustomization } = await import('../customization');
  const { useI18n } = await import('../i18n');
  const { useTheme } = await import('../themeContext');
  const { useTranscriptRenderMode } = await import('../transcriptRenderMode');
  const { useTranscriptDocumentExpanded } = await import(
    '../transcriptRenderMode'
  );
  const { useDaemonStatusCards } = await import(
    './messages/daemon-status-cards-context'
  );
  return {
    MessageList: (props: Record<string, unknown> & { messages: Message[] }) => {
      if (observed.shouldThrow) throw new Error('message-list boom');
      const customization = useWebShellCustomization();
      observed.values.push({
        props,
        theme: useTheme(),
        language: useI18n().language,
        renderMode: useTranscriptRenderMode(),
        documentExpanded: useTranscriptDocumentExpanded(),
        compactMode: React.useContext(CompactModeContext),
        daemonStatusCards: useDaemonStatusCards(),
        customization: customization as Record<string, unknown>,
      });
      return React.createElement('div', { 'data-testid': 'message-list' });
    },
  };
});

// 【補足】モック登録後に動的 import（トップレベル await）で本体を読み込む。
const { WebShellTranscript } = await import('./WebShellTranscript');

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】タイムスタンプを埋めたテスト用ブロックを作るヘルパー。
function block(
  value: Omit<
    DaemonTranscriptBlock,
    'clientReceivedAt' | 'createdAt' | 'updatedAt'
  >,
): DaemonTranscriptBlock {
  return {
    ...value,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
  } as DaemonTranscriptBlock;
}

// 【補足】描画して、同じルートで再描画する render() を返すヘルパー（props 変更時の再変換を検証するため）。
function mount(node: ReactNode): {
  container: HTMLElement;
  root: Root;
  render: (next: ReactNode) => void;
} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return {
    container,
    root,
    render(next) {
      act(() => root.render(next));
    },
  };
}

// 【補足】最後に記録された観測値を返す。MessageList が一度も描画されていなければ例外にする。
function latestObservation(): Observation {
  const value = observed.values.at(-1);
  if (!value) throw new Error('MessageList was not rendered');
  return value;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  observed.values.length = 0;
  observed.shouldThrow = false;
  vi.restoreAllMocks();
});

describe('WebShellTranscript contract', () => {
  // 【補足】ブロックがメッセージに変換されること（キャンセルは言語に応じた定型文の system メッセージ）、
  // デーモン状態カードの組み込みレンダラーとカスタマイズ（overscan）が渡ること、
  // 承認待ち無し・応答中でない固定値で描画されること、さらにライブ専用のコールバック
  // （再試行、分岐、変更レビュー、成果物を開く等）を一切渡さないことを検証。読み取り専用の境界を保証する。
  it('converts blocks and fixes MessageList at the readonly boundary', () => {
    const blocks = [
      block({ id: 'user', kind: 'user', text: 'hello' }),
      block({ id: 'cancelled', kind: 'prompt_cancelled' }),
    ];
    mount(
      <WebShellTranscript
        blocks={blocks}
        language="zh-CN"
        workspaceCwd="/workspace"
        virtualScrollThreshold={25}
        overscan={0}
      />,
    );

    const { props, customization, daemonStatusCards } = latestObservation();
    expect(daemonStatusCards).toBe(DAEMON_STATUS_CARD_RENDERERS);
    expect(customization.overscan).toBe(0);
    expect(props.messages).toMatchObject([
      { id: 'user', role: 'user', content: 'hello' },
      {
        id: 'cancelled',
        role: 'system',
        content: getTranslator('zh-CN')('request.cancelled'),
      },
    ]);
    expect(props).toMatchObject({
      pendingApproval: null,
      isResponding: false,
      workspaceCwd: '/workspace',
      virtualScrollThreshold: 25,
    });
    for (const callback of [
      'onShowContextDetail',
      'onRetryClick',
      'onBranchSession',
      'onReviewChanges',
      'onOpenArtifact',
      'onOpenScheduledTask',
      'onTurnOutputOpen',
    ]) {
      expect(props).not.toHaveProperty(callback);
    }
  });

  // 【補足】見た目のカスタマイズ（テーマ、言語 'zh' → 'zh-CN' への正規化、最大幅、思考のコンパクト表示、
  // 表の描画方式、アイコン、成果物の画像描画、ツール見出し/ターン末尾の追加描画）が Context 経由で渡り、
  // ルート要素にもテーマ・lang・幅の CSS 変数が反映されることを検証。描画モードは readonly のまま。
  it('provides visual customization without enabling interactive mode', () => {
    const renderToolHeaderExtra = vi.fn();
    const renderAssistantTurnFooter = vi.fn();
    const artifact = { renderImage: vi.fn() };
    mount(
      <WebShellTranscript
        blocks={[]}
        theme="light"
        language="zh"
        chatMaxWidth={720}
        compactThinking
        collapseCompletedTurns={false}
        markdownTableMode="advanced"
        composerTagIcons={{ file: '/file.svg' }}
        artifact={artifact}
        renderToolHeaderExtra={renderToolHeaderExtra}
        renderAssistantTurnFooter={renderAssistantTurnFooter}
      />,
    );

    const observation = latestObservation();
    expect(observation).toMatchObject({
      theme: 'light',
      language: 'zh-CN',
      renderMode: 'readonly',
      compactMode: false,
    });
    expect(observation.customization).toMatchObject({
      compactThinking: true,
      collapseCompletedTurns: false,
      markdownTableMode: 'advanced',
      composerTagIcons: { file: '/file.svg' },
      artifact,
      renderToolHeaderExtra,
      renderAssistantTurnFooter,
    });
    const root = document.querySelector<HTMLElement>('[data-web-shell-root]');
    expect(root?.classList.contains('dark')).toBe(false);
    expect(root?.lang).toBe('zh-CN');
    expect(root?.style.getPropertyValue('--chat-content-width')).toBe('720px');
    expect(
      root?.style.getPropertyValue('--chat-responsive-content-width'),
    ).toBe('min(720px, clamp(440px, 85cqw, calc(100cqw - 128px)))');
  });

  // 【補足】document モードでは、指定された props を上書きして文書向けの値に固定することを検証:
  // 仮想スクロール無効（閾値を Number.MAX_SAFE_INTEGER）、タイムライン非表示、ターンを折りたたまない、
  // 表は basic 描画、全体展開状態 true。印刷・PDF 化などで全内容が DOM に存在する必要があるため。
  it('uses the non-virtualized, expanded document boundary', () => {
    mount(
      <WebShellTranscript
        blocks={[]}
        renderMode="document"
        collapseCompletedTurns
        markdownTableMode="advanced"
        virtualScrollThreshold={1}
      />,
    );

    const observation = latestObservation();
    expect(observation.renderMode).toBe('document');
    expect(observation.documentExpanded).toBe(true);
    expect(observation.props.virtualScrollThreshold).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(observation.props.hideSessionTimeline).toBe(true);
    expect(observation.customization.collapseCompletedTurns).toBe(false);
    expect(observation.customization.markdownTableMode).toBe('basic');
    expect(
      document
        .querySelector('[data-web-shell-root]')
        ?.getAttribute('data-transcript-render-mode'),
    ).toBe('document');
  });

  // 【補足】documentExpanded=false を指定すると、描画モードは document のまま展開状態だけが false として
  // Context とルート要素の data-document-expanded 属性に反映されることを検証。
  it('projects the document-wide expansion state without changing render mode', () => {
    mount(
      <WebShellTranscript
        blocks={[]}
        renderMode="document"
        documentExpanded={false}
      />,
    );

    const observation = latestObservation();
    expect(observation.renderMode).toBe('document');
    expect(observation.documentExpanded).toBe(false);
    expect(
      document
        .querySelector('[data-web-shell-root]')
        ?.getAttribute('data-document-expanded'),
    ).toBe('false');
  });

  // 【補足】ツールの引数・出力の扱いがモードで異なることを検証:
  // - readonly モード: 生の rawInput / rawOutput をそのまま使う
  // - document モード: 生データではなく、表示用に整えられた preview / resultPreview（「安全な射影」）を使う
  // 文書として外部へ共有される場合に、監査用の生データ（RAW_*）を含めないための設計。
  it('uses safe tool projections only in document mode', () => {
    const blocks: DaemonTranscriptBlock[] = [
      {
        id: 'write-block',
        kind: 'tool',
        toolCallId: 'write-call',
        toolName: 'write_file',
        title: 'Write file',
        status: 'completed',
        rawInput: {
          file_path: 'src/generated.ts',
          content: 'RAW_CONTENT\n',
        },
        rawOutput: { audit: 'RAW_RESULT' },
        preview: {
          kind: 'file_diff',
          path: 'src/generated.ts',
          newText: 'SAFE_CONTENT\n',
        },
        resultPreview: { kind: 'text', text: 'SAFE_RESULT' },
        clientReceivedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const view = mount(<WebShellTranscript blocks={blocks} />);

    const readonlyMessage = latestObservation().props.messages[0];
    const readonlyTool =
      readonlyMessage?.role === 'tool_group'
        ? readonlyMessage.tools[0]
        : undefined;
    expect(readonlyTool?.args).toEqual({
      file_path: 'src/generated.ts',
      content: 'RAW_CONTENT\n',
    });
    expect(readonlyTool?.rawOutput).toEqual({ audit: 'RAW_RESULT' });

    view.render(<WebShellTranscript blocks={blocks} renderMode="document" />);
    const documentMessage = latestObservation().props.messages[0];
    const documentTool =
      documentMessage?.role === 'tool_group'
        ? documentMessage.tools[0]
        : undefined;
    expect(documentTool?.args).toEqual({
      path: 'src/generated.ts',
      newText: 'SAFE_CONTENT\n',
    });
    expect(documentTool?.rawOutput).toBe('SAFE_RESULT');
  });

  // 【補足】言語が変わると定型文（キャンセル表示）が再翻訳され、ブロックが空になると空配列になることを検証。
  // 変換結果をメモ化していても、依存値（言語・ブロック）の変更で正しく作り直されることの確認。
  it('reconverts on language or block changes and supports an empty list', () => {
    const blocks = [block({ id: 'cancelled', kind: 'prompt_cancelled' })];
    const view = mount(<WebShellTranscript blocks={blocks} language="en" />);
    expect(latestObservation().props.messages[0]).toMatchObject({
      content: getTranslator('en')('request.cancelled'),
    });

    view.render(<WebShellTranscript blocks={blocks} language="zh-CN" />);
    expect(latestObservation().props.messages[0]).toMatchObject({
      content: getTranslator('zh-CN')('request.cancelled'),
    });

    view.render(<WebShellTranscript blocks={[]} language="zh-CN" />);
    expect(latestObservation().props.messages).toEqual([]);
  });

  // 【補足】MessageList 内で例外が起きても、公開コンポーネントのルートにあるエラーバウンダリが受け止め、
  // ホストアプリ全体を落とさずに role="alert" のエラー表示（中国語ロケールの「出了点问题」）を出すことを検証。
  it('contains failures from the message tree in the public root boundary', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    observed.shouldThrow = true;
    const { container } = mount(
      <WebShellTranscript blocks={[]} language="zh-CN" />,
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '出了点问题',
    );
  });
});
