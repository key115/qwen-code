import { describe, expect, it } from 'vitest';
import type { DaemonSessionTaskWithWorkflowStatus } from '@qwen-code/sdk/daemon';
import { getTranslator } from '../i18n';
import {
  buildTaskExplainQuestion,
  explainDisplayLabel,
  getComposerTaskChipGroups,
  isComposerTask,
} from './composerTasks';

// 【補足】このファイルの役割: utils/composerTasks.ts（入力欄の上に並ぶ「バックグラウンドタスク」チップ）の単体テスト。
// セッションではシェルコマンド・モニター・ワークフロー・サブエージェントがバックグラウンドで動くことがあり、
// それらを種類ごとにまとめたチップとして表示する（components/ComposerTaskChips.tsx が描画）。
// - isComposerTask() / getComposerTaskChipGroups(): どのタスクをチップに出すか、どう並べるかを決める。
// - buildTaskExplainQuestion(): チップの「?」ボタンで、そのタスクについて AI に尋ねる
//   サイド質問（side question: 本筋の会話とは別に投げる質問）の文面を作る（App.tsx から呼ばれる）。
//   daemon はサイド質問を 4096 文字までしか受け付けないため、各項目を切り詰めて上限内に収める。
// - explainDisplayLabel(): パネルに表示するタスク名を短く切り詰める。
// 文字列の切り詰めでは、絵文字のようなサロゲートペア（UTF-16 で 2 つのコード単位を使う文字）を
// 途中で切って壊れた文字を残さないことも検証している。

// 【補足】全タスク共通の既定フィールド。`'running' as const` で status を string ではなく
// リテラル型 'running' として扱わせ、各タスク型の status（ユニオン型）に代入できるようにしている。
const base = {
  id: 'task-1',
  label: 'task',
  description: 'task',
  status: 'running' as const,
  startTime: 0,
  runtimeMs: 0,
};

describe('isComposerTask', () => {
  // 【補足】isComposerTask はエージェント以外（shell / monitor / workflow）を対象にする。
  // 【補足】`Array<[Task, boolean]>` は「タスクと期待値」のタプル（固定長配列）の配列。
  it('shows non-agent tasks and excludes agents', () => {
    const tasks: Array<[DaemonSessionTaskWithWorkflowStatus, boolean]> = [
      [
        {
          ...base,
          kind: 'agent',
          isBackgrounded: false,
          subagentType: 'general-purpose',
        },
        false,
      ],
      [
        {
          ...base,
          kind: 'agent',
          isBackgrounded: true,
          subagentType: 'general-purpose',
        },
        false,
      ],
      [
        {
          ...base,
          kind: 'shell',
          command: 'npm test',
          cwd: '/workspace',
        },
        true,
      ],
      [
        {
          ...base,
          kind: 'monitor',
          command: 'watch logs',
          eventCount: 0,
          lastEventTime: 0,
          droppedLines: 0,
        },
        true,
      ],
      [
        {
          ...base,
          kind: 'workflow',
          isBackgrounded: true,
          currentPhase: null,
          phaseVisits: [],
          dispatches: [],
          agentsDispatched: 0,
          agentsCompleted: 0,
          tokensSpent: 0,
          tokenBudgetTotal: null,
          recentLogs: [],
          pendingApprovalCount: 0,
        },
        true,
      ],
    ];

    for (const [task, expected] of tasks) {
      expect(isComposerTask(task)).toBe(expected);
    }
  });

  it('excludes retained workflow history', () => {
    // getWorkflowTasks() merges the project's saved runs into the same
    // list. Counting them would present the whole retained history as this
    // session's background work.
    // （訳）getWorkflowTasks() は、プロジェクトに保存された過去のワークフロー実行も同じ一覧にまとめて返す。
    // それらまで数えると、保存されている履歴全体をこのセッションのバックグラウンド作業として見せてしまう。
    const historical: DaemonSessionTaskWithWorkflowStatus = {
      ...base,
      status: 'completed',
      kind: 'workflow',
      isHistorical: true,
      isBackgrounded: false,
      currentPhase: null,
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      recentLogs: [],
      pendingApprovalCount: 0,
    };
    expect(isComposerTask(historical)).toBe(false);
    expect(isComposerTask({ ...historical, isHistorical: false })).toBe(true);
  });
});

describe('getComposerTaskChipGroups', () => {
  // 【補足】`Type['status']` はインデックスアクセス型で、タスク型の status プロパティの型（ユニオン）を取り出す。
  type Status = DaemonSessionTaskWithWorkflowStatus['status'];
  // 【補足】以下は種類ごとのテスト用タスクを ID と status だけ指定して作るファクトリ関数群。
  const agent = (
    id: string,
    status: Status,
    isBackgrounded = true,
  ): DaemonSessionTaskWithWorkflowStatus =>
    ({
      ...base,
      id,
      kind: 'agent',
      status,
      isBackgrounded,
      subagentType: 'general-purpose',
    }) as DaemonSessionTaskWithWorkflowStatus;
  const shell = (id: string, status: Status) =>
    ({
      ...base,
      id,
      kind: 'shell',
      status,
      command: 'npm test',
      cwd: '/workspace',
    }) as DaemonSessionTaskWithWorkflowStatus;
  const monitor = (id: string, status: Status) =>
    ({
      ...base,
      id,
      kind: 'monitor',
      status,
    }) as DaemonSessionTaskWithWorkflowStatus;
  const workflow = (id: string, status: Status, isHistorical = false) =>
    ({
      ...base,
      id,
      kind: 'workflow',
      status,
      isHistorical,
      isBackgrounded: true,
      currentPhase: null,
      phaseVisits: [],
      dispatches: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      recentLogs: [],
      pendingApprovalCount: 0,
    }) as DaemonSessionTaskWithWorkflowStatus;
  // 【補足】グループ化の結果を [種類, タスク ID 一覧] の配列に要約して比較しやすくするヘルパー。
  // includeAgents はホスト側の設定で、バックグラウンドエージェントをチップに含めるかどうか。
  const summary = (
    tasks: DaemonSessionTaskWithWorkflowStatus[],
    includeAgents = true,
  ) =>
    getComposerTaskChipGroups(tasks, { includeAgents }).map((group) => [
      group.kind,
      group.tasks.map((task) => task.id),
    ]);

  // 【補足】入力順に関係なく、workflow → agent → shell → monitor の固定順でグループ化する。
  // 一時停止中（paused）のエージェント agent-2 は除外されるが、一時停止中のワークフローは残る点に注意。
  it('groups unfinished tasks by kind in a fixed order', () => {
    expect(
      summary([
        shell('shell-1', 'running'),
        monitor('monitor-1', 'running'),
        agent('agent-1', 'running'),
        workflow('workflow-1', 'running'),
        agent('agent-2', 'paused'),
        shell('shell-2', 'running'),
        workflow('workflow-2', 'pausing'),
        workflow('workflow-3', 'paused'),
      ]),
    ).toEqual([
      ['workflow', ['workflow-1', 'workflow-2', 'workflow-3']],
      ['agent', ['agent-1']],
      ['shell', ['shell-1', 'shell-2']],
      ['monitor', ['monitor-1']],
    ]);
  });

  it('drops finished tasks so no "done" chip lingers', () => {
    const finished: Status[] = ['completed', 'failed', 'cancelled'];
    expect(
      summary(
        finished.flatMap((status) => [
          shell(`shell-${status}`, status),
          monitor(`monitor-${status}`, status),
          workflow(`workflow-${status}`, status),
          agent(`agent-${status}`, status),
        ]),
      ),
    ).toEqual([]);
  });

  it('leaves out workflow history, foreground agents and parked agents', () => {
    expect(
      summary([
        workflow('history', 'running', true),
        agent('foreground', 'running', false),
        // Paused agents are retained all session; a chip would never clear.
        // （訳）一時停止したエージェントはセッション中ずっと保持されるので、チップにすると永遠に消えない。
        agent('parked', 'paused'),
      ]),
    ).toEqual([]);
  });

  it('leaves out background agents when the host asks it to', () => {
    expect(
      summary(
        [agent('agent-1', 'running'), shell('shell-1', 'running')],
        false,
      ),
    ).toEqual([['shell', ['shell-1']]]);
  });
});

// 【補足】サイド質問文の組み立て。質問は「このセッションにはバックグラウンドタスクがある…」という
// UI 言語の指示文に、種類・状態・経過時間・コマンドなどの事実（facts）を 1 行ずつ埋め込んだもの。
// 各項目の上限: ラベル/説明 400 文字、コマンド 500 文字、プロンプト 1200 文字、
// アクティビティ 160 文字、ログ 200 文字（最新 5 件のみ）。最後に全体を 4096 文字以内に収める最終ガードがある。
describe('buildTaskExplainQuestion', () => {
  // 【補足】getTranslator は i18n の翻訳関数を返す。英語と中国語の両方で上限内に収まるかを確かめるため 2 つ用意する。
  const en = getTranslator('en');
  const zh = getTranslator('zh-CN');
  const shellTask: DaemonSessionTaskWithWorkflowStatus = {
    ...base,
    kind: 'shell',
    runtimeMs: 65_000,
    command: 'npm run dev',
    cwd: '/workspace',
  };
  const workflowTask: DaemonSessionTaskWithWorkflowStatus = {
    ...base,
    kind: 'workflow',
    isBackgrounded: true,
    currentPhase: 'Review',
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 4,
    agentsCompleted: 2,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: ['log-0', 'log-1', 'log-2', 'log-3', 'log-4', 'log-5', 'log-6'],
    pendingApprovalCount: 1,
  };

  it('carries the shell command, working directory and elapsed time', () => {
    const question = buildTaskExplainQuestion(shellTask, en);
    expect(question).toContain('This session has a background task');
    expect(question).toContain('Kind: shell');
    expect(question).toContain('Status: running');
    expect(question).toContain('Elapsed: 1m 5s');
    expect(question).toContain('Command: npm run dev');
    expect(question).toContain('Working directory: /workspace');
  });

  it('carries the agent prompt and only the last five activities', () => {
    const question = buildTaskExplainQuestion(
      {
        ...base,
        kind: 'agent',
        isBackgrounded: true,
        subagentType: 'code-reviewer',
        prompt: 'Review the auth changes',
        recentActivities: Array.from({ length: 7 }, (_, i) => ({
          name: `tool-${i}`,
          description: `did thing ${i}`,
          at: i,
        })),
      },
      en,
    );
    expect(question).toContain('Agent type: code-reviewer');
    expect(question).toContain('Task prompt: Review the auth changes');
    expect(question).toContain('Recent activity: tool-2: did thing 2');
    expect(question).toContain('Recent activity: tool-6: did thing 6');
    expect(question).not.toContain('tool-1: did thing 1');
  });

  it('caps the prompt excerpt so one field cannot swamp the question', () => {
    const question = buildTaskExplainQuestion(
      {
        ...base,
        kind: 'agent',
        isBackgrounded: true,
        prompt: 'p'.repeat(5_000),
      },
      en,
    );
    expect(question).toContain('p'.repeat(1_200));
    expect(question).not.toContain('p'.repeat(1_201));
  });

  it('carries the monitor command and event count', () => {
    const question = buildTaskExplainQuestion(
      {
        ...base,
        kind: 'monitor',
        command: 'watch logs',
        eventCount: 12,
        lastEventTime: 0,
        droppedLines: 0,
      },
      en,
    );
    expect(question).toContain('Command: watch logs');
    expect(question).toContain('Events observed: 12');
  });

  it('carries workflow phase, progress, approvals and the log tail', () => {
    const question = buildTaskExplainQuestion(workflowTask, en);
    expect(question).toContain('Current phase: Review');
    expect(question).toContain('Agents completed: 2/4');
    expect(question).toContain('Pending approvals: 1');
    expect(question).toContain('Recent log: log-2');
    expect(question).toContain('Recent log: log-6');
    expect(question).not.toContain('Recent log: log-1');
  });

  it('fits the daemon side-question cap in every UI language', () => {
    // Every field is excerpt-capped, so a maximal task stays within the
    // budget through the per-field cuts alone; the ellipsis asserted below
    // comes from those excerpts. The final guard has dedicated cases too.
    //
    // 日本語
    // どの項目も抜粋時に上限で切られるので、最大級のタスクでも項目ごとの切り詰めだけで予算内に収まる。
    // 下で確認している省略記号（…）はその抜粋から来ている。最終ガードには専用のテストケースが別にある。
    const task: DaemonSessionTaskWithWorkflowStatus = {
      ...base,
      kind: 'agent',
      isBackgrounded: true,
      label: 'L'.repeat(20_000),
      prompt: 'p'.repeat(20_000),
    };
    for (const t of [en, zh]) {
      const question = buildTaskExplainQuestion(task, t);
      expect(question.length).toBeLessThanOrEqual(4096);
      expect(question).toContain('…');
    }
  });

  it('does not strand a surrogate when the cut lands inside an emoji', () => {
    const question = buildTaskExplainQuestion(
      {
        ...base,
        kind: 'agent',
        isBackgrounded: true,
        // The leading 'x' forces the 400-char cut inside a pair; a pure
        // emoji string would cut on a pair boundary and skip the guard.
        // （訳）先頭の 'x' によって、400 文字目での切断がサロゲートペアの途中に来るようにしている。
        // 絵文字だけの文字列だとペアの境界で切れてしまい、ガード処理を通らない。
        label: 'x' + '😀'.repeat(10_000),
      },
      en,
    );
    // 【補足】2 つの正規表現は「後ろに下位サロゲートがない上位サロゲート」「前に上位サロゲートがない
    // 下位サロゲート」＝ペアが壊れた文字を検出する。これが残ると文字化けや JSON 送信エラーの原因になる。
    expect(question.length).toBeLessThanOrEqual(4096);
    expect(question).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(question).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('writes the instruction in the UI language', () => {
    expect(buildTaskExplainQuestion(shellTask, zh)).toContain(
      '这个会话有一个后台任务',
    );
    expect(buildTaskExplainQuestion(shellTask, en)).toContain(
      'This session has a background task',
    );
  });

  it('omits absent agent fields instead of emitting empty lines', () => {
    const question = buildTaskExplainQuestion(
      { ...base, kind: 'agent', isBackgrounded: true },
      en,
    );
    expect(question).toContain('Kind: agent');
    expect(question).not.toContain('Task prompt:');
    expect(question).not.toContain('Agent type:');
    expect(question).not.toContain('Recent activity:');
  });

  it('omits phase, approval and log lines for a quiet workflow', () => {
    const question = buildTaskExplainQuestion(
      {
        ...workflowTask,
        currentPhase: null,
        agentsDispatched: 0,
        agentsCompleted: 0,
        recentLogs: [],
        pendingApprovalCount: 0,
      },
      en,
    );
    expect(question).toContain('Agents completed: 0/0');
    expect(question).not.toContain('Current phase:');
    expect(question).not.toContain('Pending approvals:');
    expect(question).not.toContain('Recent log:');
  });

  it('trims whitespace around the command excerpt', () => {
    const question = buildTaskExplainQuestion(
      { ...shellTask, command: '  npm run dev  ' },
      en,
    );
    expect(question).toContain('Command: npm run dev');
    expect(question).not.toContain('Command:   npm');
  });

  it('caps an uncapped field like the working directory', () => {
    const question = buildTaskExplainQuestion(
      { ...shellTask, cwd: '/w'.repeat(5_000) },
      en,
    );
    expect(question.length).toBeLessThanOrEqual(4096);
    expect(question).toContain('…');
  });

  it('fires the final guard one char past the facts budget', () => {
    // The working directory is uncapped, so it alone can overflow the
    // budget after every per-field excerpt has been applied.
    // （訳）作業ディレクトリは上限なしの項目なので、項目ごとの抜粋をすべて適用した後でも、
    // それ単独で予算を超えうる。
    // 【補足】手順: (1) 指示文テンプレートの固定部分の長さ（overhead）を求め、(2) 4096 から引いて
    // facts に使える予算を出し、(3) 他の行（scaffold）を差し引いた残りより 1 文字だけ長い cwd を渡す。
    // ちょうど 1 文字超えたときに最終ガードが働き、末尾が '…' になることを確認する境界値テスト。
    const overhead = en('tasks.explain.question', { facts: '' }).length;
    const scaffold =
      'Kind: shell\nLabel: task\nStatus: running\nElapsed: 1m 5s\n' +
      'Description: task\nCommand: npm run dev\nWorking directory: ';
    const budget = 4096 - overhead;
    const question = buildTaskExplainQuestion(
      { ...shellTask, cwd: 'w'.repeat(budget - scaffold.length + 1) },
      en,
    );
    expect(question.length).toBeLessThanOrEqual(4096);
    expect(question.endsWith('…')).toBe(true);
  });

  it('keeps the kind facts when the label is huge', () => {
    const question = buildTaskExplainQuestion(
      {
        ...shellTask,
        label: 'L'.repeat(20_000),
        command: 'npm run dev',
        cwd: '/workspace',
      },
      en,
    );
    expect(question).toContain('Command: npm run dev');
    expect(question).toContain('Working directory: /workspace');
    expect(question).toContain('L'.repeat(400));
    expect(question).not.toContain('L'.repeat(401));
  });

  it('caps the command excerpt at 500 characters', () => {
    const question = buildTaskExplainQuestion(
      { ...shellTask, command: 'c'.repeat(5_000) },
      en,
    );
    expect(question).toContain('c'.repeat(500));
    expect(question).not.toContain('c'.repeat(501));
  });

  it('caps the description excerpt at 400 characters', () => {
    const question = buildTaskExplainQuestion(
      { ...shellTask, description: 'd'.repeat(5_000) },
      en,
    );
    expect(question).toContain('d'.repeat(400));
    expect(question).not.toContain('d'.repeat(401));
  });

  it('caps each activity excerpt at 160 characters', () => {
    const question = buildTaskExplainQuestion(
      {
        ...base,
        kind: 'agent',
        isBackgrounded: true,
        recentActivities: [
          { name: 'tool', description: 'a'.repeat(5_000), at: 0 },
        ],
      },
      en,
    );
    // The cap applies to the combined "name: description" string.
    // （訳）上限は「名前: 説明」を連結した文字列全体に適用される。
    // 【補足】161 は 160 文字 + 省略記号 '…' の 1 文字分。
    const line = question
      .split('\n')
      .find((l) => l.startsWith('Recent activity:'));
    expect(line).toBeDefined();
    expect(line!.length).toBeLessThanOrEqual('Recent activity: '.length + 161);
    expect(line).toContain('…');
  });

  it('caps each log excerpt at 200 characters', () => {
    const question = buildTaskExplainQuestion(
      { ...workflowTask, recentLogs: ['l'.repeat(5_000)] },
      en,
    );
    expect(question).toContain('l'.repeat(200));
    expect(question).not.toContain('l'.repeat(201));
  });

  it('emits a daemon-shaped shell command exactly once', () => {
    // The daemon sets label and description to the command itself.
    // （訳）daemon はシェルタスクの label と description にコマンドそのものを設定する。
    // 【補足】同じ文字列を 3 行重ねると予算の無駄なので、Command 行の 1 回だけにまとめることを確認する。
    const question = buildTaskExplainQuestion(
      {
        ...shellTask,
        label: 'npm run dev',
        description: 'npm run dev',
        command: 'npm run dev',
      },
      en,
    );
    expect(question.split('npm run dev').length - 1).toBe(1);
    expect(question).not.toContain('Label:');
    expect(question).not.toContain('Description:');
    expect(question).toContain('Working directory: /workspace');
  });

  it('keeps the monitor description as its label without duplicating it', () => {
    const question = buildTaskExplainQuestion(
      {
        ...base,
        kind: 'monitor',
        label: 'watch logs',
        description: 'watch logs',
        command: 'tail -f app.log',
        eventCount: 3,
        lastEventTime: 0,
        droppedLines: 0,
      },
      en,
    );
    expect(question).toContain('Label: watch logs');
    expect(question).not.toContain('Description:');
    expect(question).toContain('Command: tail -f app.log');
  });

  it('skips an agent description that repeats its label', () => {
    const question = buildTaskExplainQuestion(
      {
        ...base,
        kind: 'agent',
        isBackgrounded: true,
        label: 'Review the change',
        description: 'Review the change',
      },
      en,
    );
    expect(question).toContain('Label: Review the change');
    expect(question).not.toContain('Description:');
  });

  it('strands no surrogate when the final guard cuts inside an emoji', () => {
    // Both parities: the cut offset depends on the template length, so one
    // variant always lands inside a pair even if the template changes.
    // （訳）偶数・奇数の両方を試す: 切断位置はテンプレートの長さに依存するので、テンプレートが変わっても
    // どちらか一方は必ずペアの途中で切れる。
    for (const cwd of ['😀'.repeat(10_000), 'w' + '😀'.repeat(10_000)]) {
      const question = buildTaskExplainQuestion({ ...shellTask, cwd }, en);
      expect(question.length).toBeLessThanOrEqual(4096);
      expect(question).not.toMatch(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
      );
    }
  });

  it('strands no surrogate when a field excerpt cuts inside an emoji', () => {
    const question = buildTaskExplainQuestion(
      {
        ...base,
        kind: 'agent',
        isBackgrounded: true,
        prompt: 'a'.repeat(1_199) + '😀' + 'b'.repeat(100),
      },
      en,
    );
    expect(question).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });
});

// 【補足】パネルに「何について質問したか」を表示するためのラベル短縮（120 文字 + '…'）。
describe('explainDisplayLabel', () => {
  it('keeps a short label verbatim', () => {
    expect(explainDisplayLabel('npm run dev')).toBe('npm run dev');
  });

  it('caps a multi-KB command label for the panel echo', () => {
    const label = 'echo ' + 'x'.repeat(4_000);
    const display = explainDisplayLabel(label);
    expect(display.length).toBeLessThanOrEqual(121);
    expect(display.endsWith('…')).toBe(true);
  });

  it('strands no surrogate when the display cut lands inside an emoji', () => {
    // The leading 'x' forces the 120-char cut inside a pair; a pure emoji
    // string would cut on a pair boundary and skip the guard.
    // （訳）先頭の 'x' で、120 文字目の切断がサロゲートペアの途中に来るようにしている。
    // 絵文字だけだとペアの境界で切れてしまい、ガード処理を通らない。
    const display = explainDisplayLabel('x' + '😀'.repeat(200));
    expect(display).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });
});
