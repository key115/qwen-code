// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../../i18n';
import type { ACPToolCall } from '../../../adapters/types';
import { WebShellCustomizationProvider } from '../../../customization';
import { TranscriptRenderModeProvider } from '../../../transcriptRenderMode';
import { formatTimestamp } from '../../MessageTimestamp';

// 【補足】このファイルの役割: SubAgentPanel.tsx（agent / Task ツールで起動されたサブエージェントの
// 実行状況パネル）の表示仕様を検証する。呼び出し元は messages/ToolGroup.tsx と
// tools/ParallelAgentsGroup.tsx。主な観点:
// - サブツール（サブエージェントが実行したツール）の行: 失敗アイコン・開始時刻・展開で詳細を表示
// - 完了時は「結論（Result）＋ステップ一覧」を同時に表示し、実行中は「ステップ＋ライブストリーム」を表示
// - document モード（静的出力）やコンパクト表示設定（compactThinking）での見え方
// - エージェントのパス（agentPath、例 /root/security）はヘッダーに表示せずホバー（title）でだけ見せる
// SubAgentPanel pulls in ToolGroup, which reads both todo contexts.
// SubAgentPanel は ToolGroup を読み込み、ToolGroup は 2 つの ToDo コンテキストを参照する。
// 【補足】そのため WebShellContexts を、空の Map を既定値に持つ最小限のコンテキストだけに差し替える。
vi.mock('../../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

// 【補足】モック適用後に動的 import で読み込む（SubAgentPanel → ToolGroup → WebShellContexts の順に評価される）。
// 【推測】ToolGroup との循環 import もあるため、静的 import の評価順に頼らない書き方にしている。
const { SubAgentPanel } = await import('./SubAgentPanel');

// 【補足】React に「act() を使うテスト環境」であることを伝えるフラグ（未設定だと警告が出る）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】描画したルートとコンテナを記録し、afterEach でまとめてアンマウント・削除する。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

// 【補足】SubAgentPanel を英語 UI で描画するヘルパー。常に展開済み（defaultExpanded）・
// インライン表示（inline）で描画し、options で次を切り替えられる:
// - compactThinking: カスタマイズ設定（WebShellCustomizationProvider）のコンパクト表示
// - hideHeader: ヘッダー行を隠すか（既定 true。ヘッダーを検証するテストだけ false にする）
// - renderMode: 'interactive'（通常の画面）か 'document'（静的トランスクリプト）か
function renderPanel(
  tool: ACPToolCall,
  options: {
    compactThinking?: boolean;
    hideHeader?: boolean;
    renderMode?: 'interactive' | 'document';
  } = {},
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language="en">
        <TranscriptRenderModeProvider
          value={options.renderMode ?? 'interactive'}
        >
          <WebShellCustomizationProvider
            value={{ compactThinking: options.compactThinking }}
          >
            <SubAgentPanel
              tool={tool}
              defaultExpanded
              inline
              hideHeader={options.hideHeader ?? true}
            />
          </WebShellCustomizationProvider>
        </TranscriptRenderModeProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

// 【補足】サブツールを 1 つだけ持つ完了済みエージェント（Task ツール呼び出し）を作るファクトリ。
function makeAgentWithSubTool(subTool: ACPToolCall): ACPToolCall {
  return {
    callId: 'agent-1',
    toolName: 'Task',
    status: 'completed',
    args: { description: 'demo agent' },
    subTools: [subTool],
  };
}

// 【補足】サブツール行と本文（結論・ステップ・ストリーム）の表示に関するテスト群。
describe('SubAgentPanel sub-tool timestamps', () => {
  // 【補足】バックグラウンド実行のエージェントが完了したが、その結果をメインエージェントがまだ
  // 処理していない（backgroundResultPending）場合、元のエージェントのヘッダーに「Awaiting processing」を出す。
  it('shows pending result processing on the original agent header', () => {
    const container = renderPanel(
      {
        callId: 'agent-1',
        toolName: 'Task',
        status: 'completed',
        backgroundResultPending: true,
      },
      { hideHeader: false },
    );
    expect(container.textContent).toContain('Awaiting processing');
  });
  // 【補足】失敗したサブツールは「Failed」という文字ではなく、エラーアイコン（SVG）で示す。
  it('marks a failed sub-tool with an error icon instead of text', () => {
    const container = renderPanel(
      makeAgentWithSubTool({
        callId: 'sub-1',
        toolName: 'Read',
        status: 'failed',
      }),
    );

    const errorIcon = container.querySelector('[class*="iconError"]');
    expect(errorIcon).not.toBeNull();
    expect(errorIcon?.querySelector('svg')).not.toBeNull();
    expect(container.textContent).not.toContain('Failed');
  });

  // 【補足】完了時の結果（rawOutput の task_execution 形式の result）は、アシスタント発言と同じ
  // Markdown レンダラーで描画される（'**done**' が太字 <strong> になる）。
  it('renders completed result content through assistant markdown', () => {
    const container = renderPanel({
      callId: 'agent-1',
      toolName: 'Task',
      status: 'completed',
      rawOutput: {
        type: 'task_execution',
        result: '**done**',
      },
    });
    const markdown = container.querySelector(
      '[data-markdown-source="assistant"]',
    );
    expect(markdown).not.toBeNull();
    expect(markdown?.querySelector('strong')?.textContent).toBe('done');
  });

  // 【補足】各サブツールの開始時刻が、メインのトランスクリプトの行と同じ形式で表示されることを確認する。
  it('renders each sub-tool start time, like the main transcript rows', () => {
    // A past date so formatTimestamp always renders the dated form; the
    // expectation is derived from the same formatter, so it matches
    // regardless of the test machine's clock or timezone.
    // 過去の日付を使うので、formatTimestamp は常に日付付きの形式で描画する。期待値も同じ
    // フォーマッターから作るため、テスト実行マシンの時計やタイムゾーンに関係なく一致する。
    const startTime = new Date('2020-01-02T03:04:05').getTime();
    const container = renderPanel(
      makeAgentWithSubTool({
        callId: 'sub-1',
        toolName: 'Read',
        status: 'completed',
        startTime,
      }),
    );
    expect(container.textContent).toContain(formatTimestamp(startTime));
  });

  // 【補足】startTime の無いサブツールでは時刻を表示しない（参照用の日時が出ていないことで確認）。
  it('renders a sub-tool without a start time unchanged (no time shown)', () => {
    const reference = new Date('2020-01-02T03:04:05').getTime();
    const container = renderPanel(
      makeAgentWithSubTool({
        callId: 'sub-1',
        toolName: 'Read',
        status: 'completed',
      }),
    );
    expect(container.textContent).not.toContain(formatTimestamp(reference));
  });

  // 【補足】サブツール行は折りたたみ時にコマンド（'npm test'）だけを表示し、出力の要約は出さない。
  // 行（role="button"）をクリックして展開すると出力全体が表示されることを確認する。
  it('keeps sub-tools expandable while hiding their collapsed output summary', () => {
    const container = renderPanel(
      makeAgentWithSubTool({
        callId: 'sub-1',
        toolName: 'Shell',
        status: 'completed',
        args: { command: 'npm test' },
        content: [
          {
            type: 'content',
            content: { text: 'first line\nsecond line' },
          },
        ],
      }),
    );
    const row = Array.from(container.querySelectorAll('[role="button"]')).find(
      (el) => el.textContent?.includes('Shell'),
    ) as HTMLElement | undefined;

    expect(row).toBeDefined();
    expect(row!.textContent).toContain('npm test');
    expect(container.textContent).not.toContain('first line');
    act(() => row!.click());
    expect(container.textContent).toContain('first line');
    expect(container.textContent).toContain('second line');
  });

  // 【補足】完了時は結論（Result）とステップ一覧（Tools (1)）を、タブ切り替えなしで見出し付きで同時に表示する。
  it('shows the conclusion and the step list together when complete', () => {
    const container = renderPanel({
      callId: 'agent-1',
      toolName: 'Task',
      status: 'completed',
      rawOutput: { type: 'task_execution', result: 'all references found' },
      subTools: [{ callId: 'sub-1', toolName: 'Grep', status: 'completed' }],
    });
    // No tab switching: both sections render at once, captioned.
    // タブ切り替えは無い: 両方のセクションが見出し付きで同時に描画される。
    expect(container.textContent).toContain('all references found');
    expect(container.textContent).toContain('Grep');
    expect(container.textContent).toContain('Result');
    expect(container.textContent).toContain('Tools (1)');
  });

  // 【補足】実行中はステップ一覧と、サブエージェントの途中出力（subContent）のライブストリームを同時に表示する。
  it('shows steps and the live stream together while running', () => {
    const container = renderPanel({
      callId: 'agent-1',
      toolName: 'Task',
      status: 'in_progress',
      subContent: 'scanning for usages…',
      subTools: [{ callId: 'sub-1', toolName: 'Grep', status: 'in_progress' }],
    });
    expect(container.textContent).toContain('Grep');
    expect(container.textContent).toContain('scanning for usages…');
    // The live stream renders as a <pre>; while running it must be present.
    // ライブストリームは <pre> として描画される。実行中は必ず存在しなければならない。
    expect(container.querySelector('[class*="stream"]')).not.toBeNull();
    // The running flow is uncaptioned — no conclusion exists yet.
    // 実行中の表示には見出しが付かない。まだ結論が存在しないため。
    expect(container.textContent).not.toContain('Result');
  });

  // 【補足】document モードでは、compactThinking が有効でもライブストリームを折りたたまず
  // （streamCollapsed クラスなし）、展開ボタン（aria-expanded を持つ要素）も出さないことを確認する。
  // 静的出力では操作できないため、すべての内容を見える状態にしておく必要がある。
  it('keeps the live stream fully expanded in compact document mode', () => {
    const container = renderPanel(
      {
        callId: 'agent-1',
        toolName: 'Task',
        status: 'in_progress',
        subContent: Array.from(
          { length: 20 },
          (_, index) => `stream line ${index}`,
        ).join('\n'),
      },
      { compactThinking: true, renderMode: 'document' },
    );
    const stream = container.querySelector('pre[class*="stream"]');

    expect(stream).not.toBeNull();
    expect(stream?.className).not.toContain('streamCollapsed');
    expect(container.querySelector('[aria-expanded]')).toBeNull();
  });

  // 【補足】完了後の subContent は結論として Markdown で描画し、実行中用の <pre> ストリームとしては出さない。
  it('renders a completed agent stream text as the conclusion, not the live stream', () => {
    // The conclusion-first invariant: once complete, subContent is the
    // conclusion (assistant markdown), never the running <pre> stream.
    // 「結論優先」の不変条件: 完了後の subContent は結論（アシスタントの Markdown）であり、
    // 実行中の <pre> ストリームには決してならない。
    const container = renderPanel({
      callId: 'agent-1',
      toolName: 'Task',
      status: 'completed',
      subContent: 'the final answer',
    });
    const conclusion = container.querySelector(
      '[data-markdown-source="assistant"]',
    );
    expect(conclusion).not.toBeNull();
    expect(conclusion?.textContent).toContain('the final answer');
    expect(container.querySelector('[class*="stream"]')).toBeNull();
  });

  // 【補足】ステップ一覧は compactThinking の設定に関係なく、常に高さ上限付きのスクロール領域
  // （scrollWindow）に入ることを確認する。
  it('always scroll-caps the step list, regardless of compactThinking', () => {
    // The tabs are gone, so the conclusion renders above the steps; the step
    // list carries the scroll cap unconditionally (previously compact-only)
    // so a long list can never push the conclusion off-screen. The test runs
    // with the default (non-compact) customization.
    // タブは廃止されたので、結論はステップの上に描画される。ステップ一覧には（以前はコンパクト表示時
    // だけだった）スクロール上限を無条件に付け、長い一覧が結論を画面外に押し出さないようにしている。
    // このテストは既定の（コンパクトでない）カスタマイズ設定で実行する。
    const container = renderPanel({
      callId: 'agent-1',
      toolName: 'Task',
      status: 'completed',
      subTools: [{ callId: 'sub-1', toolName: 'Grep', status: 'completed' }],
    });
    const stepWindow = container.querySelector('[class*="scrollWindow"]');
    expect(stepWindow).not.toBeNull();
    expect(stepWindow?.className).toContain('tools');
  });

  // 【補足】専用の表示を持たないサブツール（list_directory。表示名は ListFiles）の結果も、
  // 行を展開するまでは表示せず、展開すると「Result」見出し付きで出力が表示されることを確認する。
  it('hides non-standard sub-tool details until the row is expanded', () => {
    const container = renderPanel(
      makeAgentWithSubTool({
        callId: 'sub-1',
        toolName: 'list_directory',
        status: 'completed',
        rawOutput: 'src\npackage.json',
      }),
    );
    const row = Array.from(container.querySelectorAll('[role="button"]')).find(
      (el) => el.textContent?.includes('ListFiles'),
    ) as HTMLElement | undefined;

    expect(row).toBeDefined();
    expect(container.textContent).not.toContain('package.json');
    act(() => row!.click());
    expect(container.textContent).toContain('Result');
    expect(container.textContent).toContain('package.json');
  });
});

// 【補足】エージェントのパス（agentPath。デーモンが付与する、親子関係を表す /root/<名前>/... 形式の
// 識別子）の表示に関するテスト群。
describe('SubAgentPanel agent path', () => {
  // 【補足】深いパス（/root/security/deps）でも画面上の文字としては出さず、名前要素の title 属性
  // （ホバー時のツールチップ）にだけ設定されることを確認する。
  it('keeps the path on the name title without rendering it as a chip', () => {
    // Nothing in the projection can produce a path deeper than `/root/<name>`
    // today: the nested sub-content fallback was unreachable, so a visible
    // nested-path chip claimed a capability the wire never delivers. The path
    // stays available on hover, where it is accurate at any depth.
    // 現状、画面用の変換（projection）で `/root/<name>` より深いパスが作られることは無い。入れ子の
    // サブコンテンツ用フォールバックは到達不能だったので、入れ子パスのチップを見せると、通信
    // （wire）上で実際には届かない機能があるかのように見えてしまっていた。パスはホバー時に
    // 表示され続け、そこではどの深さでも正確である。
    const container = renderPanel(
      {
        callId: 'agent-1',
        toolName: 'Task',
        status: 'completed',
        args: { subagent_type: 'security' },
        agentPath: '/root/security/deps',
      },
      { hideHeader: false },
    );
    expect(container.textContent).not.toContain('/root/security/deps');
    expect(
      container.querySelector('[title="/root/security/deps"]'),
    ).not.toBeNull();
  });

  // 【補足】深さ 1 のパス（/root/general-purpose）も同様に、見える文字としては出さず title にだけ設定する。
  it('keeps a depth-1 path off the visible header but on the name title', () => {
    // At depth 1 the path's last segment *is* the type name the header already
    // shows, so rendering both is noise; hover still gives the full path.
    // 深さ 1 では、パスの最後の要素はヘッダーが既に表示している種類名そのものなので、両方を描画すると
    // ノイズになる。ホバーすれば完全なパスは引き続き確認できる。
    const container = renderPanel(
      {
        callId: 'agent-1',
        toolName: 'Task',
        status: 'completed',
        args: { subagent_type: 'general-purpose' },
        agentPath: '/root/general-purpose',
      },
      { hideHeader: false },
    );
    expect(container.textContent).not.toContain('/root/general-purpose');
    expect(
      container.querySelector('[title="/root/general-purpose"]'),
    ).not.toBeNull();
  });

  // 【補足】デーモンが agentPath を付与していない場合は、パス関連の title も文字も一切出さない。
  it('renders no path chrome when the daemon stamped no identity', () => {
    const container = renderPanel(
      { callId: 'agent-1', toolName: 'Task', status: 'completed' },
      { hideHeader: false },
    );
    expect(container.querySelector('[title^="/root"]')).toBeNull();
    expect(container.textContent).not.toContain('/root');
  });
});
