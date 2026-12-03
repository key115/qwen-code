// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionAgentRunFrame } from '@qwen-code/sdk/daemon';
import { getTranslator, I18nProvider } from '../../i18n';
import {
  canRetryRun,
  describeRun,
  INPUT_PREVIEW_MAX_CHARS,
  SessionAgentLiveRuns,
  squadEngagements,
  STALL_NOTICE_MS,
  toApprovalRequest,
} from './session-agent-live-runs';

// 【補足】このファイルの役割: チャット画面で、ワークスペースエージェント（@メンションで呼ばれた別エージェント）の
// 実行中の様子をカード表示する SessionAgentLiveRuns（./session-agent-live-runs.tsx、App.tsx から表示）と、
// その補助関数群のテスト。
// - describeRun: 実行状態（待ち行列・承認待ち・停滞・失敗）を 1 行の説明文と「要注意」フラグに変換。
// - toApprovalRequest: サブ実行の権限要求を、メインチャットの承認カード（ToolApproval）用の形式に変換。
// - canRetryRun: 再試行ボタンを出してよいか。
// - squadEngagements: スクワッド（squad: リーダー＋メンバーのエージェント集団）ごとの参加状況を集計。
// データはデーモンから届く SessionAgentRunFrame（1 実行分の状態スナップショット）。

// 【補足】React に act() 対応のテスト環境であることを伝えるフラグ。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】t は英語の翻訳関数。run() は既定値（実行中の reviewer エージェント）を持つ実行フレームを作り、
// 引数 over（Partial: 一部のプロパティだけ）で上書きできるテストデータ生成ヘルパー。
const t = getTranslator('en');
const run = (
  over: Partial<SessionAgentRunFrame> = {},
): SessionAgentRunFrame => ({
  type: 'run',
  sessionId: 's1',
  runId: 'r1',
  author: { agentId: 'a1', name: 'reviewer', color: '#f80' },
  status: 'running',
  activityAt: 1_000,
  ...over,
});

describe('describeRun', () => {
  // 【補足】状態ごとの説明文と attention（ユーザーの注意が必要か）の組み合わせを検証する:
  // - 待ち行列 3 番目 → 「2 つ前に居る」（自分の前の件数で表現）、1 番目 → 「空いたら開始」。
  // - 承認待ち → 要注意。最終活動から STALL_NOTICE_MS 経過（停滞）→ 要注意。失敗 → 要注意。
  // - 完了 → 説明文なし。第 2 引数は現在時刻（ミリ秒）。
  it('words the queue, approval, stall and failure states', () => {
    expect(
      describeRun(run({ status: 'queued', queuePosition: 3 }), 0, t),
    ).toEqual({ text: 'reviewer is queued, 2 ahead', attention: false });
    expect(
      describeRun(run({ status: 'queued', queuePosition: 1 }), 0, t).text,
    ).toBe('reviewer is queued and starts when it is free');
    expect(describeRun(run({ status: 'awaiting_approval' }), 0, t)).toEqual({
      text: 'reviewer is waiting for your approval',
      attention: true,
    });
    expect(describeRun(run(), 1_000 + STALL_NOTICE_MS, t).attention).toBe(true);
    expect(describeRun(run({ status: 'failed' }), 0, t).attention).toBe(true);
    expect(
      describeRun(run({ status: 'completed' }), 0, t).text,
    ).toBeUndefined();
  });
});

// 【補足】サブ実行の権限要求（requestId/options の optionId/name）が、メインチャットの承認カードの
// PermissionRequest 形式（id/label）に変換され、タイトル 'WriteFile: docs/a.md' のコロン以降が description になること。
it('maps a run permission onto the main chat approval card', () => {
  expect(
    toApprovalRequest(
      {
        requestId: 'p1',
        title: 'WriteFile: docs/a.md',
        toolName: 'write_file',
        options: [
          { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      },
      'reviewer',
      t,
    ),
  ).toEqual({
    id: 'p1',
    title: 'WriteFile: docs/a.md',
    toolName: 'write_file',
    content: [],
    rawInput: { description: 'docs/a.md' },
    options: [
      { id: 'yes', label: 'Allow', kind: 'allow_once' },
      { id: 'no', label: 'Reject', kind: 'reject_once' },
    ],
  });
});

describe('approval input preview', () => {
  const options = [
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' as const },
  ];

  // 【補足】シェル実行系ツールは、どのエージェントプログラム（Claude / Codex / Qwen）からの要求でも
  // 実行するコマンドを表示すること（toolKind: 'execute'）。入力プレビューの形式がプログラムごとに異なる点を吸収している。
  it('shows a shell tool its command, whichever program asked', () => {
    // Claude: Bash with JSON input.
    // Claude の場合: Bash ツールで、入力は JSON（command フィールドを持つ）。
    expect(
      toApprovalRequest(
        {
          requestId: 'p1',
          title: 'Bash: npm test',
          toolName: 'Bash',
          inputPreview: JSON.stringify({
            command: 'npm test',
            description: 'Run tests',
          }),
          options,
        },
        'claude-B',
        t,
      ),
    ).toMatchObject({
      toolKind: 'execute',
      content: [],
      rawInput: { description: 'npm test', command: 'npm test' },
    });
    // Codex: exec_command with argv.
    // Codex の場合: exec_command ツールで、command が引数配列（argv）。空白で連結して表示する。
    expect(
      toApprovalRequest(
        {
          requestId: 'p2',
          title: 'exec_command',
          toolName: 'exec_command',
          inputPreview: JSON.stringify({ command: ['git', 'status'] }),
          options,
        },
        'codex',
        t,
      ).rawInput,
    ).toEqual({ command: 'git status' });
    // A clipped preview is not JSON: shown as it came.
    // 途中で切り詰められたプレビューは JSON として解析できない: 届いたままの文字列を表示する。
    expect(
      toApprovalRequest(
        {
          requestId: 'p3',
          title: 'execute',
          toolName: 'execute',
          inputPreview: '{"command":"echo hi…',
          options,
        },
        'qwen',
        t,
      ).rawInput,
    ).toEqual({ command: '{"command":"echo hi…' });
  });

  // 【補足】シェル以外のツールの入力は、JSON なら 2 スペースのインデントで整形したテキストとして表示し
  // （contentIsInput=true）、長すぎる場合は INPUT_PREVIEW_MAX_CHARS 文字で切って末尾に '…' を付けること。
  it("shows any other tool's input as indented, bounded text", () => {
    const request = toApprovalRequest(
      {
        requestId: 'p1',
        title: 'Write: docs/a.md',
        toolName: 'Write',
        inputPreview: JSON.stringify({ file_path: 'docs/a.md', content: 'x' }),
        options,
      },
      'claude-B',
      t,
    );
    expect(request.toolKind).toBeUndefined();
    expect(request.contentIsInput).toBe(true);
    expect(request.content).toEqual([
      {
        type: 'text',
        text: '{\n  "file_path": "docs/a.md",\n  "content": "x"\n}',
      },
    ]);
    expect(request.rawInput).toEqual({ description: 'docs/a.md' });

    const long = toApprovalRequest(
      {
        requestId: 'p2',
        title: 'mcp_tool',
        toolName: 'mcp_tool',
        inputPreview: 'y'.repeat(INPUT_PREVIEW_MAX_CHARS + 50),
        options,
      },
      'claude-B',
      t,
    );
    expect(long.content[0]?.text).toHaveLength(INPUT_PREVIEW_MAX_CHARS + 1);
    expect(long.content[0]?.text?.endsWith('…')).toBe(true);
  });
});

// 【補足】再試行は、デーモンが retryable と印を付けた「終了済み」の実行（失敗・オフライン・記録を失った完了）にだけ出す。
// 取り消し（cancelled）や実行中には出さない。
it('offers retry only on a finished run the daemon marked retryable', () => {
  expect(canRetryRun(run({ status: 'failed', retryable: true }))).toBe(true);
  expect(canRetryRun(run({ status: 'offline', retryable: true }))).toBe(true);
  // Finished before a restart, its record lost.
  // 再起動前に完了したが、その記録が失われたケース。
  expect(canRetryRun(run({ status: 'completed', retryable: true }))).toBe(true);
  expect(canRetryRun(run({ status: 'failed' }))).toBe(false);
  expect(canRetryRun(run({ status: 'offline' }))).toBe(false);
  expect(canRetryRun(run({ status: 'cancelled', retryable: true }))).toBe(
    false,
  );
  expect(canRetryRun(run({ status: 'running', retryable: true }))).toBe(false);
});

describe('SessionAgentLiveRuns', () => {
  // 【補足】描画したルートを記録し、各テスト後にまとめて unmount・除去する。
  // render() は onCancel / onRespond の既定モック（解決済み Promise を返す）を用意し、handlers で上書きできる。
  const mounted: Array<{
    root: ReturnType<typeof createRoot>;
    node: HTMLElement;
  }> = [];
  afterEach(() => {
    for (const { root, node } of mounted) {
      act(() => root.unmount());
      node.remove();
    }
    mounted.length = 0;
  });

  function render(runs: SessionAgentRunFrame[], handlers = {}) {
    const node = document.createElement('div');
    document.body.appendChild(node);
    const root = createRoot(node);
    mounted.push({ root, node });
    const props = {
      onCancel: vi.fn().mockResolvedValue(undefined),
      onRespond: vi.fn().mockResolvedValue(undefined),
      ...handlers,
    };
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SessionAgentLiveRuns runs={runs} {...props} />
        </I18nProvider>,
      ),
    );
    return { node, ...props };
  }

  // 【補足】実行カードにエージェント名・途中までの出力・ステップ・トークン数・Stop ボタンが表示され、
  // Stop で onCancel(runId) が呼ばれること。toLocaleString() は実行環境のロケールに依存する桁区切りを再現するため。
  it('renders each run as the agent message with its steps, tokens and a Stop', () => {
    const { node, onCancel } = render([
      run({
        outputText: 'Partial answer',
        steps: [{ id: 's1', title: 'Read: a.ts', status: 'running' }],
        totalTokens: 1500,
      }),
    ]);
    expect(node.textContent).toContain('reviewer');
    expect(node.textContent).toContain('Partial answer');
    expect(node.textContent).toContain('Read: a.ts');
    expect(node.textContent).toContain(`${(1500).toLocaleString()} tokens`);
    // Tokens sit in the steps' muted block, as on the recorded reply, not
    // loose in the message at body size.
    // トークン数は、記録済みの返信と同じく、ステップ一覧の控えめな表示ブロック内に置く。
    // 本文サイズでメッセージ中にむき出しで置かない（同じ親要素の中に <ol> があることで確認）。
    const tokens = [...node.querySelectorAll('span')].find(
      (span) => span.textContent === `${(1500).toLocaleString()} tokens`,
    );
    expect(tokens?.parentElement?.querySelector('ol')).not.toBeNull();
    const stop = [...node.querySelectorAll('button')].find(
      (button) => button.textContent === 'Stop',
    );
    act(() => stop?.click());
    expect(onCancel).toHaveBeenCalledWith('r1');
  });

  // 【補足】停止（cancelled）された実行の未完了ステップは、「実行中」ではなく「停止」として表示すること。
  it('shows an unfinished step of a stopped run as stopped, not running', () => {
    const { node } = render([
      run({
        status: 'cancelled',
        steps: [{ id: 's1', title: 'WriteFile: x.txt', status: 'running' }],
      }),
    ]);
    expect(node.querySelector('[aria-label="Stopped"]')).not.toBeNull();
    expect(node.querySelector('[aria-label="Running"]')).toBeNull();
    expect(node.querySelector('[data-running]')).toBeNull();
  });

  // 【補足】完了した実行には Stop ボタンを出さない。
  it('shows no Stop on a finished run', () => {
    const { node } = render([run({ status: 'completed', outputText: 'Done' })]);
    expect(
      [...node.querySelectorAll('button')].some(
        (button) => button.textContent === 'Stop',
      ),
    ).toBe(false);
  });

  // 【補足】完了したがまだチャット履歴に記録されていない（recorded: false）実行には、「現在の返信が終わったら
  // チャットに表示される」旨を出す。実行中や再試行可能な失敗には出さない。
  it('says a finished run waits for the current reply until it is recorded', () => {
    const pending = render([
      run({ status: 'completed', outputText: 'Done', recorded: false }),
    ]);
    expect(
      pending.node.querySelector('[data-testid="agent-run-pending"]')
        ?.textContent,
    ).toBe(
      'This reply will appear in the chat when the current reply finishes.',
    );
    const others = render([
      run({ runId: 'live', status: 'running' }),
      // Retryable: no record is coming, Retry / Dismiss say what to do.
      // 再試行可能: 記録は来ないので、Retry / Dismiss ボタンが取るべき行動を示す。
      run({
        runId: 'restarted',
        status: 'failed',
        recorded: false,
        retryable: true,
      }),
    ]);
    expect(
      others.node.querySelector('[data-testid="agent-run-pending"]'),
    ).toBeNull();
  });

  // 【補足】Retry / Dismiss は再試行可能な実行（r1）にだけ表示され、Retry で onRetry('r1') が呼ばれること。
  it('offers Retry and Dismiss on a retryable run, and only there', () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const { node } = render(
      [
        run({
          runId: 'r1',
          status: 'failed',
          recorded: false,
          retryable: true,
          error: 'daemon restarted',
        }),
        run({ runId: 'r2', status: 'failed', recorded: false }),
      ],
      { onRetry },
    );
    const retry = node.querySelectorAll('[data-testid="session-agent-retry"]');
    const dismiss = node.querySelectorAll(
      '[data-testid="session-agent-dismiss"]',
    );
    expect(retry).toHaveLength(1);
    expect(dismiss).toHaveLength(1);
    expect(
      retry[0]?.closest('[data-run-id]')?.getAttribute('data-run-id'),
    ).toBe('r1');
    expect(retry[0]?.textContent).toBe('Retry');
    expect(dismiss[0]?.textContent).toBe('Dismiss');
    act(() => (retry[0] as HTMLButtonElement).click());
    expect(onRetry).toHaveBeenCalledWith('r1');
  });

  // 【補足】ランタイムがオフラインになった実行でも、再試行可能なら Retry / Dismiss を出すこと。
  it('offers Retry and Dismiss on a retryable offline run', () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const { node } = render(
      [
        run({
          status: 'offline',
          recorded: false,
          retryable: true,
          error: 'runtime went offline',
        }),
      ],
      { onRetry },
    );
    expect(node.textContent).toContain("reviewer's runtime is offline");
    expect(
      node.querySelector('[data-testid="session-agent-retry"]'),
    ).not.toBeNull();
    expect(
      node.querySelector('[data-testid="session-agent-dismiss"]'),
    ).not.toBeNull();
  });

  // 【補足】出力がゼロ幅スペース（\u200B）など不可視文字だけなら、返信本文を表示しない（空の吹き出しを出さない）。
  it('shows no reply text for output of only invisible characters', () => {
    const { node } = render([
      run({ status: 'running', outputText: '\u200B\u200B' }),
    ]);
    expect(node.textContent).not.toContain('\u200B');
    expect(node.textContent).toContain('reviewer');
  });

  // 【補足】Dismiss はキャンセル用の経路（onCancel）で実行を片付けること。
  it('dismisses a retryable run through the cancel route', async () => {
    const { node, onCancel } = render([
      run({ status: 'failed', recorded: false, retryable: true }),
    ]);
    // No retry handler: Dismiss alone.
    // onRetry が渡されていないので、Dismiss だけを表示する。
    expect(
      node.querySelector('[data-testid="session-agent-retry"]'),
    ).toBeNull();
    await act(async () => {
      (
        node.querySelector(
          '[data-testid="session-agent-dismiss"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(onCancel).toHaveBeenCalledWith('r1');
  });

  // 【補足】承認待ちの実行カードに承認 UI を表示するが、フォーカスは奪わない（ユーザーの入力中の操作を妨げない）。
  // 選択肢を押すと onRespond(runId, requestId, optionId) で回答を送る。
  it('puts the approval on the run, without taking focus, and sends the vote', () => {
    const before = document.activeElement;
    const { node, onRespond } = render([
      run({
        status: 'awaiting_approval',
        permission: {
          requestId: 'p1',
          title: 'Bash: npm test',
          options: [
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
          ],
        },
      }),
    ]);
    expect(document.activeElement).toBe(before);
    // ToolApproval words the options itself ("Yes, allow once").
    // 選択肢の表示文言は ToolApproval 自身が決める（"Yes, allow once" のように）ので、正規表現で緩く探す。
    const allow = [...node.querySelectorAll('button')].find((button) =>
      /allow once/i.test(button.textContent ?? ''),
    );
    expect(allow).toBeDefined();
    act(() => allow?.click());
    expect(onRespond).toHaveBeenCalledWith('r1', 'p1', 'allow');
  });
});

// 【補足】スクワッドの参加状況の集計と表示のテスト。leader はスクワッドのリーダー（待ち行列中＝判断中）、
// alice / bob はメンバー。squadId が同じ実行を 1 つのグループにまとめる。
describe('squad engagements', () => {
  const leader = run({
    runId: 'lead-1',
    status: 'queued',
    squadId: 'sq_1',
    squadName: 'crew',
    author: { agentId: 'ag_lead', name: 'lead', squadName: 'crew' },
  });
  const alice = run({
    runId: 'a-1',
    squadId: 'sq_1',
    squadName: 'crew',
    author: { agentId: 'ag_a', name: 'alice', color: '#0a0' },
  });
  const bob = run({
    runId: 'b-1',
    squadId: 'sq_1',
    author: { agentId: 'ag_b', name: 'bob' },
  });

  // 【補足】実行中の run をスクワッドごとにまとめ、リーダー名とメンバーの状態（working / replied）を返すこと。
  // スクワッドに属さない run（solo）は無視し、同じメンバーの古い完了済み run より新しい実行中の run を優先する。
  it('groups live runs by squad: the leader and its members', () => {
    expect(
      squadEngagements([
        alice,
        bob,
        leader,
        run({ runId: 'x', author: { agentId: 'x', name: 'solo' } }),
        run({ ...alice, runId: 'a-0', status: 'completed' }),
      ]),
    ).toEqual([
      {
        squadId: 'sq_1',
        squadName: 'crew',
        leader: 'lead',
        // alice is working again on a second ask.
        // alice は 2 回目の依頼で再び作業中（古い完了済み run 'a-0' ではなく実行中の状態になる）。
        members: [
          { name: 'alice', state: 'working', color: '#0a0' },
          { name: 'bob', state: 'working' },
        ],
      },
    ]);
    // A member whose reply is being recorded has replied.
    // 返信を記録中のメンバーは「返信済み」とみなす。
    expect(
      squadEngagements([
        leader,
        run({ ...alice, status: 'completed', recorded: false }),
      ]),
    ).toEqual([
      {
        squadId: 'sq_1',
        squadName: 'crew',
        leader: 'lead',
        members: [{ name: 'alice', state: 'replied', color: '#0a0' }],
      },
    ]);
    // A finished leader, or a member that did not complete, shows nothing.
    // リーダーが完了済み、またはメンバーが完了しなかった場合は、何も表示しない。
    expect(
      squadEngagements([
        run({ ...leader, status: 'completed' }),
        run({ ...bob, status: 'failed', retryable: true, recorded: false }),
      ]),
    ).toEqual([]);
  });

  // 【補足】スクワッドごとに 1 本の状態バー（role="status"）を実行カードの上に描画し、
  // スクワッドのタグ → 各参加者（アバター頭文字・名前・状態）の順に並べること。言語切り替え（zh-CN）も確認する。
  it('renders one bar per engagement above the runs: the squad tag, then each participant', () => {
    const node = document.createElement('div');
    const root = createRoot(node);
    act(() =>
      root.render(
        <I18nProvider language="en">
          <SessionAgentLiveRuns
            runs={[
              leader,
              alice,
              run({ ...bob, status: 'completed', recorded: false }),
            ]}
            onCancel={vi.fn()}
            onRespond={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    const bar = node.querySelector('[data-squad-id="sq_1"]');
    expect(bar?.getAttribute('role')).toBe('status');
    expect(bar?.getAttribute('aria-label')).toBe('Squad crew');
    // The squad's tag leads the bar; no middle dots.
    // スクワッドのタグがバーの先頭に来る。区切りの中黒（·）は使わない。
    expect(bar?.firstElementChild?.getAttribute('data-squad-tag')).toBe('crew');
    expect(bar?.textContent).not.toContain('·');
    // Each participant: avatar initial, name, then its state: "deciding" for
    // the leader, a labelled spinner or check for a member.
    // 各参加者: アバターの頭文字、名前、そして状態。リーダーは "deciding"（判断中）という文字、
    // メンバーはラベル付きのスピナー（作業中）かチェック（返信済み）のアイコン。
    const entries = [...(bar?.querySelectorAll('[data-state]') ?? [])].map(
      (entry) => [
        entry.getAttribute('data-state'),
        entry.textContent,
        entry.querySelector('svg')?.getAttribute('aria-label') ?? null,
      ],
    );
    expect(entries).toEqual([
      ['deciding', 'Lleaddeciding', null],
      ['working', 'Aalice', 'working'],
      ['replied', 'Bbob', 'replied'],
    ]);
    // A member's avatar takes its agent's color, as on its replies.
    // メンバーのアバターは、その返信と同じく、エージェントの色で着色される（色未設定の bob は着色なし）。
    expect(
      bar?.querySelector('[data-state="working"] [data-tinted="true"]'),
    ).not.toBeNull();
    expect(
      bar?.querySelector('[data-state="replied"] [data-tinted]'),
    ).toBeNull();
    act(() =>
      root.render(
        <I18nProvider language="zh-CN">
          <SessionAgentLiveRuns
            runs={[leader]}
            onCancel={vi.fn()}
            onRespond={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    const zhBar = node.querySelector('[data-squad-id="sq_1"]');
    expect(zhBar?.textContent).toBe('crewLlead决定中');
    expect(zhBar?.querySelectorAll('[data-state]')).toHaveLength(1);
    act(() => root.unmount());
  });
});
