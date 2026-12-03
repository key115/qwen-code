import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionTaskWithWorkflowStatus,
  DaemonSessionWorkflowTaskStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall } from '../adapters/types';
import { findWorkflowTaskForTool } from './workflowTasks';

// 【補足】このファイルの役割: findWorkflowTaskForTool()（utils/workflowTasks.ts）の単体テスト。
// エージェントが `workflow` ツールを呼ぶと、デーモン側でワークフロー実行（run、ID は wf_...）がタスクとして登録される。
// チャット画面の ToolGroup.tsx は、ツール呼び出し 1 件に対応するワークフロータスクを見つけて、その進行グラフを表示する。
// 対応付けの優先順位:
// 1. タスクの toolUseId がツール呼び出しの callId と一致するもの（親ツールとの直接リンク）。
// 2. ツールの出力テキストから読み取った runId（JSON の "runId"、"Run ID: ..." など）と一致し、
//    かつ他のツールにリンクされていないタスク。
// 3. 実行中（pending/in_progress）のツールに限り、引数 resumeFromRunId（再開元の run ID）。
// 間違ったタスクを対応付けると別の実行のグラフが表示されてしまうため、確信がなければ undefined を返す。

// 【補足】テスト用の実行中ワークフロータスクを作るヘルパー（toolUseId は未設定＝どのツールにもリンクされていない）。
function workflowTask(id: string): DaemonSessionWorkflowTaskStatus {
  return {
    kind: 'workflow',
    id,
    label: 'Channel analysis',
    description: 'Analyze channel packages',
    status: 'running',
    startTime: 1_000,
    runtimeMs: 200,
    isBackgrounded: false,
    currentPhase: 'Inspect',
    phaseVisits: [],
    dispatches: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
  };
}

// 【補足】テスト用の workflow ツール呼び出しを作るヘルパー。Partial<T> は T の全プロパティを省略可能にした型で、
// 必要な項目だけ上書きできる。`...overrides` はスプレッド構文で、後に書いたプロパティが既定値を上書きする。
function workflowTool(overrides: Partial<ACPToolCall>): ACPToolCall {
  return {
    callId: 'workflow-call',
    toolName: 'workflow',
    status: 'in_progress',
    ...overrides,
  };
}

describe('findWorkflowTaskForTool', () => {
  const tasks: DaemonSessionTaskWithWorkflowStatus[] = [
    workflowTask('wf_expected'),
    workflowTask('wf_other'),
  ];

  // 【補足】実行中のツールの途中出力（subContent）に含まれる JSON の runId で対応付けられること。
  it('matches a live workflow update by its runId payload', () => {
    expect(
      findWorkflowTaskForTool(
        tasks,
        workflowTool({
          subContent:
            '```json\n{"runId":"wf_expected","status":"running"}\n```',
        }),
      )?.id,
    ).toBe('wf_expected');
  });

  // 【補足】まだ出力がなくても、toolUseId が callId と一致するタスクがあればそれを返す（配列の順序に依存しない）。
  it('prefers the parent tool identity before live output arrives', () => {
    const linked = workflowTask('wf_expected');
    linked.toolUseId = 'workflow-call';
    expect(
      findWorkflowTaskForTool(
        [workflowTask('wf_other'), linked],
        workflowTool({ subContent: undefined }),
      )?.id,
    ).toBe('wf_expected');
  });

  // 【補足】バックグラウンド実行で完了したツールの結果テキスト「Run ID: wf_expected」から対応付けられること。
  it('matches a completed background workflow by its result text', () => {
    expect(
      findWorkflowTaskForTool(
        tasks,
        workflowTool({
          status: 'completed',
          rawOutput:
            'Workflow started in background.\nRun ID: wf_expected\nStatus: running',
        }),
      )?.id,
    ).toBe('wf_expected');
  });

  // 【補足】失敗したワークフローの出力（エラーメッセージの後に JSON が続く）からも runId を読み取れること。
  it('matches a failed workflow by its terminal run payload', () => {
    expect(
      findWorkflowTaskForTool(
        tasks,
        workflowTool({
          status: 'completed',
          rawOutput:
            'Workflow failed: boom\n\n{"runId":"wf_expected","phases":[]}',
        }),
      )?.id,
    ).toBe('wf_expected');
  });

  // 【補足】runId が一致しても、そのタスクが別のツール呼び出しにリンク済みなら対応付けない（誤表示を防ぐ）。
  it('does not use the runId fallback for a task linked to another tool', () => {
    const linkedElsewhere = workflowTask('wf_expected');
    linkedElsewhere.toolUseId = 'another-workflow-call';

    expect(
      findWorkflowTaskForTool(
        [linkedElsewhere],
        workflowTool({
          rawOutput: '{"runId":"wf_expected","status":"running"}',
        }),
      ),
    ).toBeUndefined();
  });

  // 【補足】出力に run を特定する情報がなければ、推測でタスクを選ばず undefined を返す。
  it('does not guess when the tool contains no run identity', () => {
    expect(
      findWorkflowTaskForTool(
        tasks,
        workflowTool({ subContent: 'Starting agents' }),
      ),
    ).toBeUndefined();
  });

  it('pairs a live resume with its source run before output arrives', () => {
    // The argued use of the resumeFromRunId fallback: the resumed run
    // registers under the same id, so the graph is the right one to show
    // while the call is still in flight.
    // resumeFromRunId フォールバックを使う正当な場面: 再開された実行は同じ ID で登録されるので、
    // 呼び出しがまだ実行中の間は、そのグラフを表示するのが正しい。
    expect(
      findWorkflowTaskForTool(
        tasks,
        workflowTool({
          status: 'in_progress',
          args: { resumeFromRunId: 'wf_expected' },
        }),
      )?.id,
    ).toBe('wf_expected');
  });

  it('does not pair a resume that never launched with the source run', () => {
    // A terminal call carrying no run identity in its text is the
    // never-registered case — a script compile error, or cancelled before
    // start. Falling back to the SOURCE run there renders that run's graph
    // as this failed call's detail instead of its actual error text.
    // 終了済み（terminal）の呼び出しで、テキストに run の識別情報がないものは「一度も登録されなかった」ケース
    // — スクリプトのコンパイルエラーや開始前のキャンセルなど。そこで再開元（SOURCE）の run に
    // フォールバックすると、この失敗した呼び出しの詳細として、本来のエラーテキストではなく
    // 再開元の run のグラフが表示されてしまう。
    expect(
      findWorkflowTaskForTool(
        tasks,
        workflowTool({
          status: 'completed',
          args: { resumeFromRunId: 'wf_expected' },
        }),
      ),
    ).toBeUndefined();
  });
});
