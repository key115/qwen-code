// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { WebShellTranscript } from './WebShellTranscript';

// 【補足】このファイルの役割: 埋め込み用の読み取り専用会話ログ WebShellTranscript（client/components/WebShellTranscript.tsx、
// 公開 API は client/transcript.ts）を jsdom 上に実際に描画し、DOM レベルで検証する結合テスト。
// - デーモンのプロバイダー無しで各種ブロック（ユーザー/思考/ツール/サブエージェント/計画/状態/エラー/キャンセル）が描画できること
// - TODO・計画スナップショットの詳細表示、AskUserQuestion（ユーザーへの質問ツール）の結果表示
// - 承認待ち操作やセッションリンクなど「ライブ専用の操作」を出さないこと
// - ポータルルートのテーマ/言語設定、カスタム Markdown レンダラー失敗時のフォールバック
// 変換ロジック単体のテストは WebShellTranscript.test.tsx 側にある。

// 【補足】描画したルートの一覧。afterEach でまとめてアンマウントする（個別に unmount した分は取り除く）。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

// 【補足】テスト用ブロックを作るヘルパー。3 種のタイムスタンプを同じ値で埋める。
// Omit<T, K> は型 T から K のプロパティを取り除いた型（TypeScript の組み込みユーティリティ型）。
function block(
  value: Omit<
    DaemonTranscriptBlock,
    'clientReceivedAt' | 'createdAt' | 'updatedAt'
  >,
  timestamp = 1,
): DaemonTranscriptBlock {
  return {
    ...value,
    clientReceivedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  } as DaemonTranscriptBlock;
}

// 【補足】高さ 640px のコンテナへ描画し、個別に unmount できる関数も返す（ポータル要素の後始末を検証するため）。
function render(node: ReactNode): {
  container: HTMLElement;
  unmount: () => void;
} {
  const container = document.createElement('div');
  container.style.height = '640px';
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  const entry = { root, container };
  mounted.push(entry);
  return {
    container,
    unmount() {
      const index = mounted.indexOf(entry);
      if (index >= 0) mounted.splice(index, 1);
      act(() => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

describe('WebShellTranscript DOM integration', () => {
  // 【補足】代表的なブロック種別をデーモン用プロバイダー無しでまとめて描画できることを検証。
  // 思考（thought）は既定で折りたたまれ、「Expand thinking」ボタンで展開すると本文が見える。
  // 計画（plan:）は status ブロックの JSON テキストから復元され、キャンセルは定型文で表示される。
  it('renders representative transcript blocks without daemon providers', () => {
    const blocks: DaemonTranscriptBlock[] = [
      block({ id: 'u1', kind: 'user', text: 'Inspect the project' }, 1),
      block({ id: 't1', kind: 'thought', text: 'Thinking through it' }, 2),
      block(
        {
          id: 'tool1',
          kind: 'tool',
          toolCallId: 'call1',
          title: 'Read package file',
          toolName: 'read_file',
          status: 'completed',
          preview: { kind: 'file_read', path: 'package.json' },
          rawOutput: 'package contents',
        },
        3,
      ),
      block(
        {
          id: 'agent1',
          kind: 'tool',
          toolCallId: 'agent-call-1',
          title: 'Explore the codebase',
          toolName: 'Task',
          status: 'completed',
          preview: { kind: 'generic' },
          rawInput: { subagent_type: 'Explore', prompt: 'Find the entrypoint' },
          rawOutput: 'Found the entrypoint',
        },
        4,
      ),
      block({ id: 'a1', kind: 'assistant', text: '**Finished** reading.' }, 5),
      block(
        {
          id: 'p1',
          kind: 'status',
          text: `plan: ${JSON.stringify({
            sessionUpdate: 'plan',
            entries: [{ content: 'Verify the design', status: 'in_progress' }],
          })}`,
        },
        6,
      ),
      block({ id: 's1', kind: 'status', text: 'Historical status' }, 7),
      block({ id: 'e1', kind: 'error', text: 'Historical error' }, 8),
      block({ id: 'c1', kind: 'prompt_cancelled' }, 9),
    ];
    const { container } = render(
      <WebShellTranscript
        blocks={blocks}
        collapseCompletedTurns={false}
        language="en"
      />,
    );

    expect(container.textContent).toContain('Inspect the project');
    expect(container.textContent).not.toContain('Thinking through it');
    const thinkingToggle = container.querySelector<HTMLButtonElement>(
      'button[title="Expand thinking"]',
    );
    expect(thinkingToggle).not.toBeNull();
    act(() => thinkingToggle?.click());
    expect(container.textContent).toContain('Thinking through it');
    expect(container.textContent).toContain('Read package file');
    expect(container.textContent).toContain('Explore the codebase');
    expect(container.textContent).toContain('Finished');
    expect(container.textContent).toContain('Verify the design');
    expect(container.textContent).toContain('Historical status');
    expect(container.textContent).toContain('Historical error');
    expect(container.textContent).toContain('You cancelled this request');
  });

  // 【補足】todo_write ツールの 2 つのスナップショット（開始時と完了時）から、タスクの詳細
  // （トークン差分: 入力 300-100=200、キャッシュ 40-10=30、出力 80-20=60、API 時間 1.0s、経過時間 4.0s）を
  // 導出して表示することを検証。2 回の更新は「Updated task list ... 2 times」の 1 つのまとめに集約される。
  it('derives task detail from todo_write transcript snapshots', () => {
    const todoSnapshot = (
      id: string,
      status: 'in_progress' | 'completed',
      timestamp: number,
      stats: {
        promptTokens: number;
        cachedTokens: number;
        candidateTokens: number;
        apiTimeMs: number;
      },
    ) =>
      block(
        {
          id,
          kind: 'tool',
          toolCallId: `${id}-call`,
          title: 'Updated Plan',
          toolName: 'todo_write',
          toolKind: 'updated_plan',
          status: 'completed',
          preview: { kind: 'generic' },
          rawOutput: {
            entries: [
              {
                id: 'task-1',
                content: 'Prepare release',
                status,
              },
            ],
            stats,
          },
        },
        timestamp,
      );
    const { container } = render(
      <WebShellTranscript
        blocks={[
          todoSnapshot('todo-start', 'in_progress', 1000, {
            promptTokens: 100,
            cachedTokens: 10,
            candidateTokens: 20,
            apiTimeMs: 500,
          }),
          todoSnapshot('todo-done', 'completed', 5000, {
            promptTokens: 300,
            cachedTokens: 40,
            candidateTokens: 80,
            apiTimeMs: 1500,
          }),
        ]}
        collapseCompletedTurns={false}
        language="en"
      />,
    );

    const summaries = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((button) => button.textContent?.includes('Updated task list'));
    expect(summaries).toHaveLength(1);
    expect(summaries[0].textContent).toContain('2 times');
    act(() => {
      summaries[0].click();
    });
    const completedSnapshot = Array.from(
      container.querySelectorAll<HTMLElement>('[role="button"]'),
    ).find((row) => row.textContent?.includes('1/1'))?.parentElement;
    expect(completedSnapshot).not.toBeNull();
    act(() => {
      completedSnapshot?.querySelector<HTMLElement>('[role="button"]')?.click();
    });
    const detailButton = completedSnapshot?.querySelector<HTMLButtonElement>(
      'button[title="Show task detail"]',
    );
    expect(detailButton).not.toBeNull();

    act(() => {
      detailButton?.click();
    });
    const detailText = completedSnapshot?.textContent ?? '';
    expect(detailText).toContain('Tokens');
    expect(detailText).toContain('200');
    expect(detailText).toContain('60');
    expect(detailText).toContain('30');
    expect(detailText).toContain('Time spent');
    expect(detailText).toContain('1.0s');
    expect(detailText).toContain('4.0s');
  });

  // 【補足】計画（plan）のスナップショットが 2 つあるとき、それぞれが別の Plan 見出しとして表示され、
  // 2 つ目には状態が変わったタスク（完了したタスクと着手したタスク）が含まれることを検証。
  it('derives the transition introduced by each plan snapshot', () => {
    const planSnapshot = (
      id: string,
      firstStatus: 'in_progress' | 'completed',
      secondStatus: 'pending' | 'in_progress',
      timestamp: number,
    ) =>
      block(
        {
          id,
          kind: 'status',
          text: `plan: ${JSON.stringify({
            sessionUpdate: 'plan',
            entries: [
              {
                id: 'task-1',
                content: 'Prepare release',
                status: firstStatus,
              },
              {
                id: 'task-2',
                content: 'Run verification',
                status: secondStatus,
              },
            ],
          })}`,
        },
        timestamp,
      );
    const { container } = render(
      <WebShellTranscript
        blocks={[
          planSnapshot('plan-start', 'in_progress', 'pending', 1000),
          planSnapshot('plan-next', 'completed', 'in_progress', 5000),
        ]}
        collapseCompletedTurns={false}
        language="en"
      />,
    );

    const planHeaders = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((button) => button.textContent?.includes('Plan'));
    expect(planHeaders).toHaveLength(2);
    const secondSnapshotText = planHeaders[1].parentElement?.textContent ?? '';
    expect(secondSnapshotText).toContain('Prepare release');
    expect(secondSnapshotText).toContain('Run verification');
  });

  // 【補足】未解決の権限要求（permission ブロック、ここでは AskUserQuestion の質問）は表示しないことを検証。
  // 読み取り専用ログで回答フォームや送信ボタンを出しても、応答先のライブセッションが無いため。
  it('omits pending permissions and AskUserQuestion controls', () => {
    const blocks: DaemonTranscriptBlock[] = [
      block({ id: 'u1', kind: 'user', text: 'Before permission' }),
      block({
        id: 'permission',
        kind: 'permission',
        requestId: 'request-1',
        title: 'Choose a deployment target',
        options: [
          { optionId: 'staging', label: 'Staging', raw: {} },
          { optionId: 'production', label: 'Production', raw: {} },
        ],
        toolCall: { toolCallId: 'ask-1', kind: 'think' },
        preview: {
          kind: 'ask_user_question',
          questions: [
            {
              header: 'Target',
              question: 'Where should this deploy?',
              options: [
                { label: 'Staging', raw: {} },
                { label: 'Production', raw: {} },
              ],
              raw: {},
            },
          ],
        },
      }),
    ];
    const { container } = render(<WebShellTranscript blocks={blocks} />);

    expect(container.textContent).toContain('Before permission');
    expect(container.textContent).not.toContain('Where should this deploy?');
    expect(container.textContent).not.toContain('Production');
    expect(container.querySelector('button[type="submit"]')).toBeNull();
  });

  // 【補足】解決済みの AskUserQuestion に対応するツールブロックがある場合、質問の吹き出しではなく
  // 折りたたみ可能なツール表示（「Asked 1 question」）として出し、展開すると回答結果が見えることを検証。
  // 結果が構造化されていない（文字列）ので、右側の吹き出し（chatBubble）にはしない。
  it('renders the historical result when AskUserQuestion has a tool block', () => {
    const blocks: DaemonTranscriptBlock[] = [
      block({
        id: 'permission',
        kind: 'permission',
        requestId: 'request-1',
        title: 'Ask user 1 question',
        options: [{ optionId: 'submit', label: 'Submit', raw: {} }],
        toolCall: {
          toolCallId: 'ask-1',
          kind: 'think',
          rawInput: {
            questions: [
              {
                header: 'Target',
                question: 'Where should this deploy?',
                options: [{ label: 'Staging' }, { label: 'Production' }],
              },
            ],
          },
        },
        preview: { kind: 'generic' },
        resolved: 'selected:submit',
      }),
      block(
        {
          id: 'ask-result',
          kind: 'tool',
          toolCallId: 'ask-1',
          title: 'ask_user_question',
          toolName: 'ask_user_question',
          status: 'completed',
          preview: { kind: 'generic' },
          rawOutput: 'User answer: Staging',
        },
        2,
      ),
    ];
    const { container } = render(
      <WebShellTranscript blocks={blocks} collapseCompletedTurns={false} />,
    );

    expect(container.querySelector('[class*="chatBubble"]')).toBeNull();
    const summary = container.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    expect(summary.textContent).toContain('Asked 1 question');
    act(() => summary.click());
    expect(container.textContent).toContain('User answer: Staging');
    expect(container.querySelector('button[type="submit"]')).toBeNull();
  });

  // 【補足】構造化された回答（ask_user_question_answers）は、質問を dt・回答を dd とする定義リストの吹き出しで
  // 表示され、複数行（コードブロックを含む）の回答もそのまま保たれ、操作ボタンは出ないことを両モードで検証。
  // readonly モードでは完了済みターンが折りたたまれるため、同じターンの read_file ツールは表示されないが、
  // 質問と回答はターンを折りたたんでも見えるままになる。
  it.each(['readonly', 'document'] as const)(
    'keeps question and multiline answers visible in %s mode',
    (renderMode) => {
      const questions = [
        { header: 'Choice', question: 'Which target?', options: [], raw: {} },
        { header: 'Choice', question: 'Which code?', options: [], raw: {} },
      ];
      const answer = '```ts\nconst value = 1;\nconsole.log(value);\n```';
      const text = `User has provided the following answers:\n\n**Choice**: Staging\n**Choice**: ${answer}`;
      const answers = [
        { question: 'Which target?', answer: 'Staging' },
        { question: 'Which code?', answer },
      ];
      const { container } = render(
        <WebShellTranscript
          renderMode={renderMode}
          blocks={[
            block({ id: 'u1', kind: 'user', text: 'Configure the project' }),
            block(
              {
                id: 'read',
                kind: 'tool',
                toolCallId: 'read-1',
                title: 'read_file',
                toolName: 'read_file',
                status: 'completed',
                preview: { kind: 'file_read', path: 'package.json' },
              },
              2,
            ),
            block(
              {
                id: 'ask',
                kind: 'tool',
                toolCallId: 'ask-1',
                title: 'ask_user_question',
                toolName: 'ask_user_question',
                status: 'completed',
                preview: { kind: 'ask_user_question', questions },
                rawInput: { questions },
                rawOutput: { type: 'ask_user_question_answers', text, answers },
                resultPreview: { kind: 'question_answers', text, answers },
              },
              3,
            ),
            block({ id: 'a1', kind: 'assistant', text: 'Configured.' }, 4),
          ]}
        />,
      );
      const bubble = container.querySelector(
        '[data-transcript-tool-call-id="ask-1"]',
      )!;
      expect(bubble).not.toBeNull();
      expect(
        [...bubble.querySelectorAll('dt')].map((el) => el.textContent),
      ).toEqual(['Which target?', 'Which code?']);
      expect(
        [...bubble.querySelectorAll('dd')].map((el) => el.textContent),
      ).toEqual(['Staging', answer]);
      expect(bubble.querySelector('button')).toBeNull();
      if (renderMode === 'readonly') {
        expect(
          container.querySelector('[data-transcript-tool-call-id="read-1"]'),
        ).toBeNull();
      }
    },
  );

  // 【補足】出力が無い・空文字・空白のみの AskUserQuestion は、空の吹き出しを出さずに省略することを検証。
  it.each([undefined, '', '   \n'])(
    'omits empty question bubbles: %s',
    (text) => {
      const { container } = render(
        <WebShellTranscript
          blocks={[
            block({
              id: 'ask',
              kind: 'tool',
              toolCallId: 'ask-1',
              toolName: 'ask_user_question',
              title: 'ask_user_question',
              status: 'completed',
              preview: { kind: 'generic' },
              rawOutput: text,
            }),
          ]}
        />,
      );
      expect(
        container.querySelector('[data-transcript-tool-call-id="ask-1"]'),
      ).toBeNull();
    },
  );

  // 【補足】構造化された answers があれば、表示用テキスト（text）を解析せず answers の内容だけで描画することを検証。
  // 回答内に「**B**: embedded」のような見出し風の文字列が含まれても誤って分割されず、
  // 表示文言が将来変わっても影響を受けない。
  it.each(['readonly', 'document'] as const)(
    'uses structured partial answers without parsing text in %s mode',
    (renderMode) => {
      const text = 'Display wording can change independently.';
      const answer = 'first\n**B**: embedded';
      const answers = [{ question: 'Question A?', answer }];
      const { container } = render(
        <WebShellTranscript
          renderMode={renderMode}
          blocks={[
            block({
              id: 'ask',
              kind: 'tool',
              toolCallId: 'ask-1',
              title: 'ask_user_question',
              toolName: 'ask_user_question',
              status: 'completed',
              preview: { kind: 'generic' },
              rawInput: { questions: [] },
              rawOutput: { type: 'ask_user_question_answers', text, answers },
              resultPreview: { kind: 'question_answers', text, answers },
            }),
          ]}
        />,
      );
      expect(
        [...container.querySelectorAll('dt')].map((el) => el.textContent),
      ).toEqual(['Question A?']);
      expect(
        [...container.querySelectorAll('dd')].map((el) => el.textContent),
      ).toEqual([answer]);
      expect(container.textContent).not.toContain(text);
    },
  );

  // 【補足】構造化されていない文字列の結果（回答拒否、無効な回答、旧形式の文言など）は、吹き出しや
  // 定義リストに変換せず、左側の通常のツール表示（初期状態は折りたたみ）に残すことを検証。
  // 文字列を推測で解析して誤表示するより、元の文言をそのまま見せる方が安全という設計。
  it.each([
    'User declined to answer the questions.',
    'User has provided the following answers:\n\nNo valid answers were provided.',
    'User has provided the following answers:\n\n**Target**: answer\n**Example**: literal answer text',
    'User has provided answers to all questions:\n\n**Target**: answer',
  ])('keeps unstructured results in the left tool display: %s', (text) => {
    const { container } = render(
      <WebShellTranscript
        blocks={[
          block({
            id: 'ask',
            kind: 'tool',
            toolCallId: 'ask-1',
            title: 'ask_user_question',
            toolName: 'ask_user_question',
            status: 'completed',
            preview: { kind: 'generic' },
            rawInput: {
              questions: [{ header: 'Target', question: 'Which target?' }],
            },
            rawOutput: text,
          }),
        ]}
      />,
    );
    expect(container.querySelector('[class*="chatBubble"]')).toBeNull();
    expect(container.querySelector('dl')).toBeNull();
    const summary = container.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    act(() => summary.click());
    expect(container.textContent).toContain(text.split('\n')[0]);
  });

  // 【補足】構造化回答の形式が不正（answer が数値）な場合は何も吹き出しにせず、
  // answers が空配列の場合は定義リスト無しで text だけを吹き出しに表示することを検証。
  // `$text` はテスト名にパラメータオブジェクトの text プロパティを埋め込む vitest の記法。
  it.each([
    {
      type: 'ask_user_question_answers',
      text: 'Invalid answer data',
      answers: [{ question: 'A?', answer: 1 }],
    },
    { type: 'ask_user_question_answers', text: 'No answers', answers: [] },
  ])('handles empty or invalid structured answers: $text', (result) => {
    const { container } = render(
      <WebShellTranscript
        blocks={[
          block({
            id: 'ask',
            kind: 'tool',
            toolCallId: 'ask-1',
            title: 'ask_user_question',
            toolName: 'ask_user_question',
            status: 'completed',
            preview: { kind: 'generic' },
            rawOutput: result,
          }),
        ]}
      />,
    );
    expect(container.querySelector('dl')).toBeNull();
    if (result.answers.length) {
      expect(container.querySelector('[class*="chatBubble"]')).toBeNull();
    } else {
      expect(
        container.querySelector('[class*="chatBubble"]')?.textContent,
      ).toBe(result.text);
    }
  });

  // 【補足】完了済みターンは既定で折りたたまれ、行クリックで展開（aria-expanded=true）できることを検証。
  // 展開しても思考（thought）はさらに折りたたまれており、思考トグルで初めて表示される。
  // 読み取り専用でも、こうした「見るための操作」はローカルの表示状態として許可される。
  it('keeps MessageList turn expansion as a local viewing interaction', () => {
    const { container } = render(
      <WebShellTranscript
        blocks={[
          block({ id: 'u1', kind: 'user', text: 'Collapsed turn' }, 1),
          block({ id: 't1', kind: 'thought', text: 'Hidden reasoning' }, 2),
          block({ id: 'a1', kind: 'assistant', text: 'Final answer' }, 3),
        ]}
      />,
    );
    const toggle = container.querySelector('[data-testid="toggle-u1"]');
    const row = toggle?.closest('[role="button"]');
    expect(row?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Hidden reasoning');

    act(() => {
      row?.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
    expect(row?.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).not.toContain('Hidden reasoning');
    const thinkingToggle = container.querySelector<HTMLButtonElement>(
      'button[title="Expand thinking"]',
    );
    expect(thinkingToggle).not.toBeNull();
    act(() => thinkingToggle?.click());
    expect(container.textContent).toContain('Hidden reasoning');
  });

  // 【補足】qwen-session:// 形式のセッションリンクは、リンクとして機能させず（a 要素にしない、
  // 'qwen:open-session' イベントも発火しない）文字だけ表示することを検証。ゴール（goal）状態の条件文も表示される。
  // 埋め込み先には開くべきセッション画面が無いため、ライブ UI 用のイベントを出さない。
  it('suppresses session events while preserving their text', () => {
    const sessionEvents: unknown[] = [];
    const onSession = (event: Event) =>
      sessionEvents.push((event as CustomEvent).detail);
    window.addEventListener('qwen:open-session', onSession);
    const { container } = render(
      <WebShellTranscript
        blocks={[
          block({
            id: 'assistant',
            kind: 'assistant',
            text: '[Open child](qwen-session://child-session)',
          }),
          block(
            {
              id: 'goal',
              kind: 'status',
              text: '',
              source: 'goal',
              data: {
                kind: 'set',
                condition: 'All checks pass',
                setAt: 1,
              },
            },
            2,
          ),
        ]}
        collapseCompletedTurns={false}
      />,
    );

    const sessionText = Array.from(container.querySelectorAll('span')).find(
      (element) => element.textContent === 'Open child',
    );
    expect(sessionText).not.toBeUndefined();
    expect(container.querySelector('a[role="button"]')).toBeNull();
    expect(container.textContent).toContain('All checks pass');
    expect(sessionEvents).toEqual([]);
    window.removeEventListener('qwen:open-session', onSession);
  });

  // 【補足】ルート要素とポータルルート（ダイアログ等の描画先として body 直下に作られる要素）の両方に
  // 言語（lang）とテーマ（light なので dark クラス無し）、shadcn のスコープ属性が付き、
  // アンマウント時にポータルルートが削除されることを検証。スタイルの隔離と DOM の後始末のため。
  it('mounts a themed scoped portal root and removes it on unmount', () => {
    const { container, unmount } = render(
      <WebShellTranscript blocks={[]} theme="light" language="zh-CN" />,
    );
    const root = container.querySelector<HTMLElement>('[data-web-shell-root]');
    const portal = document.body.querySelector<HTMLElement>(
      '[data-web-shell-portal-root]',
    );
    expect(root?.lang).toBe('zh-CN');
    expect(root?.classList.contains('dark')).toBe(false);
    expect(portal?.dataset.webShellShadcn).toBe('');
    expect(portal?.lang).toBe('zh-CN');
    expect(portal?.classList.contains('dark')).toBe(false);

    unmount();
    expect(
      document.body.querySelector('[data-web-shell-portal-root]'),
    ).toBeNull();
  });

  // 【補足】ホストが渡したカスタムのコードブロック描画関数が例外を投げても、組み込みの Markdown 描画に
  // フォールバックして本文全体を表示することを検証（console.error はノイズになるので黙らせる）。
  it('falls back to the built-in Markdown renderer when customization throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(
      <WebShellTranscript
        blocks={[
          block({
            id: 'assistant',
            kind: 'assistant',
            text: 'Before\n\n```ts\nconst value = 1;\n```\n\nAfter',
          }),
        ]}
        markdown={{
          renderCodeBlock() {
            throw new Error('custom renderer failed');
          },
        }}
      />,
    );
    expect(container.textContent).toContain('Before');
    expect(container.textContent).toContain('const value = 1;');
    expect(container.textContent).toContain('After');
  });
});
