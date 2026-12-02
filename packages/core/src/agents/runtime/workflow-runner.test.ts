/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEventListeners } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../../config/config.js';
import { TurnBudget } from '../../core/turn-budget.js';
import {
  getWorkflowTaskMutationKey,
  isTerminalWorkflowStatus,
  isWorkflowRunPersistenceActive,
  tryWithWorkflowTaskMutation,
  WorkflowRunRegistry,
  type WorkflowTask,
} from '../workflow-run-registry.js';
import { AgentEventEmitter } from './agent-events.js';
import {
  deriveAgentKey,
  deriveArgsSeed,
  WorkflowJournal,
  type JournalLoadResult,
} from './workflow-journal.js';
import {
  WorkflowRunner,
  WorkflowScriptNotLaunchedError,
  WorkflowJournalUnavailableError,
  WorkflowStartCancelledError,
} from './workflow-runner.js';
import {
  claimInterruptedWorkflowRuns,
  readWorkflowCheckpoint,
} from '../workflow-checkpoint.js';
import { compileWorkflowScript } from './workflow-sandbox.js';
import {
  WORKFLOW_SIZE_GUIDELINE_AGENTS,
  WORKFLOW_SIZE_WARNING_AGENTS_ENV,
} from './workflow-size.js';

const {
  createProductionDispatchMock,
  journalWrites,
  logWorkflowRunMock,
  logWorkflowSizeWarningMock,
  persistInlineWorkflowScriptMock,
  resolveSavedWorkflowScriptMock,
  readWorkflowSnapshotMock,
  writeLineMock,
  writeWorkflowCheckpointMock,
  writeWorkflowSnapshotMock,
} = vi.hoisted(() => ({
  createProductionDispatchMock: vi.fn(),
  journalWrites: [] as Array<() => void>,
  logWorkflowRunMock: vi.fn(),
  logWorkflowSizeWarningMock: vi.fn(),
  persistInlineWorkflowScriptMock: vi.fn(),
  resolveSavedWorkflowScriptMock: vi.fn(),
  readWorkflowSnapshotMock: vi.fn().mockResolvedValue(undefined),
  writeLineMock: vi.fn(),
  writeWorkflowCheckpointMock: vi.fn(),
  writeWorkflowSnapshotMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../telemetry/loggers.js', () => ({
  logWorkflowRun: logWorkflowRunMock,
  logWorkflowSizeWarning: logWorkflowSizeWarningMock,
}));

vi.mock('../workflow-snapshot.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../workflow-snapshot.js')>()),
  readWorkflowSnapshot: readWorkflowSnapshotMock,
  writeWorkflowSnapshot: writeWorkflowSnapshotMock,
}));

vi.mock('../workflow-checkpoint.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../workflow-checkpoint.js')>();
  writeWorkflowCheckpointMock.mockImplementation(
    actual.writeWorkflowCheckpoint,
  );
  return { ...actual, writeWorkflowCheckpoint: writeWorkflowCheckpointMock };
});

vi.mock('../../utils/jsonl-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../utils/jsonl-utils.js')>();
  return { ...actual, writeLine: writeLineMock };
});

vi.mock('./workflow-orchestrator.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./workflow-orchestrator.js')>();
  return {
    ...actual,
    createProductionDispatch: createProductionDispatchMock,
  };
});

vi.mock('./workflow-saved.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./workflow-saved.js')>();
  persistInlineWorkflowScriptMock.mockImplementation(
    actual.persistInlineWorkflowScript,
  );
  return {
    ...actual,
    persistInlineWorkflowScript: persistInlineWorkflowScriptMock,
    resolveSavedWorkflowScript: resolveSavedWorkflowScriptMock,
  };
});

type StartOptions = Parameters<typeof WorkflowRunner.start>[0];

/** `WorkflowRunner.start`, with a fresh signal and no args unless given. （新しいシグナルを渡して WorkflowRunner.start を呼びます。引数は指定がなければ渡しません。） */
function startRun(config: Config, options: Partial<StartOptions>) {
  return WorkflowRunner.start({
    config,
    signal: new AbortController().signal,
    args: undefined,
    ...options,
  });
}

const unused = async () => 'unused';

/** Starts a run and waits for it to settle; returns the handle. （ワークフローを開始して完了まで待ち、ハンドルを返します。） */
async function runSettled(config: Config, options: Partial<StartOptions>) {
  const handle = await startRun(config, options);
  await handle.completion;
  return handle;
}

/** Starts a run and expects it to settle ok; returns the handle. （ワークフローを開始し、正常に完了することを確認してハンドルを返します。） */
async function runOk(config: Config, options: Partial<StartOptions>) {
  const handle = await startRun(config, options);
  await expect(handle.completion).resolves.toMatchObject({ ok: true });
  return handle;
}

/** A resolved saved workflow saved under its own name. （固有の名前で保存し、その名前を解決した保存済みワークフローです。） */
const savedWorkflow = (name: string, scriptPath: string, script: string) => ({
  name,
  scriptPath,
  script,
  savedWorkflowName: name,
});

/** The per-agent counts a run's telemetry event reports. （ワークフローのテレメトリイベントが報告する、エージェント単位の件数です。） */
const agentCounts = (
  completed: number,
  failed: number,
  cached: number,
  respawned: number,
) =>
  expect.objectContaining({
    agents_completed: completed,
    agents_failed: failed,
    agents_cached: cached,
    agents_respawned: respawned,
  });

function configWithRegistry(): {
  config: Config;
  registry: WorkflowRunRegistry;
} {
  const registry = new WorkflowRunRegistry();
  const config = {
    getWorkflowRunRegistry: () => registry,
  } as unknown as Config;
  return { config, registry };
}

const storageRoots: string[] = [];

/** A fresh runtime dir for one test; removed after it. （テストごとに新しいランタイムディレクトリを作り、終了後に削除します。） */
async function makeStorageRoot(): Promise<string> {
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-workflow-runner-'),
  );
  storageRoots.push(root);
  return root;
}

/**
 * Storage stub over a real temp dir. The persisted-script path is a real
 * location on purpose: this is the surface that writes a file, and a mocked
 * `fs` would prove nothing about where the bytes land or what mode they get.
 *
 * 日本語
 * 実際の一時ディレクトリを使うストレージのスタブです。永続化するスクリプトの保存先は、意図的に実在のパスにします。ここでファイルを書き出すため、fs をモックすると内容が保存される場所やファイルのモードを検証できません。
 */
function stubStorage(config: Config, root: string): void {
  Object.assign(config, {
    storage: {
      getWorkflowRunJournalPath: (runId: string) =>
        path.join(root, runId, 'journal.jsonl'),
      getWorkflowRunSnapshotPath: (runId: string) =>
        path.join(root, `${runId}.json`),
      getWorkflowRunsDir: () => root,
      getGeneratedWorkflowsDir: () => path.join(root, 'generated'),
      getInlineWorkflowScriptPath: (runId: string) =>
        path.join(root, 'generated', 'inline', `${runId}.js`),
    },
  });
}

function observeSettlement(registry: WorkflowRunRegistry): {
  abortCount: () => number;
  terminalStatuses: string[];
} {
  let aborts = 0;
  const terminalStatuses: string[] = [];
  registry.setRegisterCallback((entry) => {
    entry.abortController.signal.addEventListener(
      'abort',
      () => {
        aborts += 1;
      },
      { once: true },
    );
  });
  registry.setStatusChangeCallback((entry) => {
    if (entry && isTerminalWorkflowStatus(entry.status)) {
      terminalStatuses.push(entry.status);
    }
  });
  return { abortCount: () => aborts, terminalStatuses };
}

const EMPTY_LOADED_JOURNAL: JournalLoadResult = {
  kind: 'loaded',
  replay: { results: new Map(), started: new Map(), failed: new Set() },
};

/** A loaded journal replaying `replay` over otherwise empty records. （ほかの記録が空の状態で replay を再現する、読み込み済みのジャーナルです。） */
const loadedJournal = (
  replay: Partial<Extract<JournalLoadResult, { kind: 'loaded' }>['replay']>,
): JournalLoadResult => ({
  kind: 'loaded',
  replay: {
    results: new Map(),
    started: new Map(),
    failed: new Set(),
    ...replay,
  },
});

/** A config over a fresh storage root (see stubStorage). （新しいストレージルートを使う設定です。stubStorage を参照してください。） */
async function storedConfig() {
  const { config, registry } = configWithRegistry();
  const root = await makeStorageRoot();
  stubStorage(config, root);
  return { config, registry, root };
}

const inlineDir = (root: string) => path.join(root, 'generated', 'inline');

/** A dispatch whose calls stay pending until the test settles the latest. （テストが直近の呼び出しを完了させるまで、実行結果を保留します。） */
function heldDispatch() {
  const held: {
    dispatch: () => Promise<string>;
    resolve?: (value: string) => void;
    reject?: (error: Error) => void;
  } = {
    dispatch: () =>
      new Promise<string>((resolve, reject) => {
        held.resolve = resolve;
        held.reject = reject;
      }),
  };
  return held;
}

// Whether `promise` settles within all microtasks plus a timer tick, so a
// negative check tells a pause gate from a gate-less resolve (which settles in
// a few microtasks without one).
//
// 日本語
// 全てのマイクロタスクとタイマー一回を進める間に、promise が確定するかを調べます。
// 確定しなければ一時停止による待機が働いていると分かります。
// 待機を通らず解決する場合は、数回のマイクロタスクで確定します。
async function settlesWithinATick(promise: Promise<unknown>) {
  let settled = false;
  void promise.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return settled;
}

/** Holds the next inline-script persist until `release`, then writes it. （次のインラインスクリプトの保存を release まで保留し、その後に書き出します。） */
function holdNextPersist(root: string, mkdir = false) {
  const persist: { release?: () => void } = {};
  persistInlineWorkflowScriptMock.mockImplementationOnce(
    async (_config: Config, runId: string, script: string) => {
      await new Promise<void>((resolve) => {
        persist.release = resolve;
      });
      const file = path.join(inlineDir(root), `${runId}.js`);
      if (mkdir) await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, script, 'utf8');
      return file;
    },
  );
  return persist;
}

type CheckpointWrite =
  typeof import('../workflow-checkpoint.js').writeWorkflowCheckpoint;

/** Routes the next checkpoint write through `wrap`, handing it the real write. （次のチェックポイントの書き込みを wrap 経由にし、実際の書き込み関数を渡します。） */
async function wrapNextCheckpointWrite(
  wrap: (
    write: () => ReturnType<CheckpointWrite>,
  ) => ReturnType<CheckpointWrite>,
) {
  const { writeWorkflowCheckpoint } = await vi.importActual<
    typeof import('../workflow-checkpoint.js')
  >('../workflow-checkpoint.js');
  writeWorkflowCheckpointMock.mockImplementationOnce(
    (...args: Parameters<CheckpointWrite>) =>
      wrap(() => writeWorkflowCheckpoint(...args)),
  );
}

/** Starts a (one-agent) run with a held dispatch; waits for the dispatch. （一つのエージェントを使うワークフローを起動し、その実行結果を保留します。呼び出しが始まるまで待ちます。） */
async function startHeld(config: Config, options: Partial<StartOptions> = {}) {
  const held = heldDispatch();
  const handle = await startRun(config, {
    script: 'return await agent("work")',
    dispatch: held.dispatch,
    ...options,
  });
  await vi.waitFor(() => expect(held.resolve).toBeDefined());
  return { held, handle };
}

/** Resumes `runId` with a one-agent script. （一つのエージェントを使うスクリプトで runId を再開します。） */
const resumeRun = (
  config: Config,
  runId: string,
  options: Partial<StartOptions> = {},
) =>
  startRun(config, {
    script: 'return await agent("work")',
    resumeFromRunId: runId,
    ...options,
  });

describe('WorkflowRunner', () => {
  beforeEach(() => {
    createProductionDispatchMock.mockReset();
    journalWrites.length = 0;
    logWorkflowRunMock.mockClear();
    persistInlineWorkflowScriptMock.mockClear();
    writeWorkflowCheckpointMock.mockClear();
    resolveSavedWorkflowScriptMock.mockReset();
    writeLineMock.mockReset();
    writeLineMock.mockResolvedValue(undefined);
    writeWorkflowSnapshotMock.mockClear();
    writeWorkflowSnapshotMock.mockResolvedValue(undefined);
    readWorkflowSnapshotMock.mockReset();
    readWorkflowSnapshotMock.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await Promise.all(
      storageRoots.splice(0).map((root) =>
        fs.rm(root, {
          recursive: true,
          force: true,
          // The launch record is appended fire-and-forget, so a run that
          // settled just before this hook can still be flushing its journal.
          // The recursive rm then races that write and fails with ENOTEMPTY.
          //
          // 日本語
          // 起動レコードは書き込みの完了を待たずに追記します。
          // そのため、このフックの直前に実行が完了しても、ジャーナルへの書き出しが続いている場合があります。
          // 再帰的な rm がその書き込みと競合すると ENOTEMPTY で失敗します。
          maxRetries: 10,
          retryDelay: 100,
        }),
      ),
    );
  });

  // The only path from the Workflow tool's authoring hint to a backgrounded
  // run's notification goes through the runner's registration. A backgrounded
  // run has no trailer; without this the hint would never reach it.
  //
  // 日本語
  // Workflow ツールの作成時のヒントをバックグラウンド実行の通知へ渡す唯一の経路は、
  // ランナーでの登録です。バックグラウンド実行には末尾に表示する情報がないため、
  // 登録しなければヒントが通知へ届きません。
  it('carries the authoring hint into a failed background run notification', async () => {
    const { config, registry } = configWithRegistry();
    const completion = vi.fn();
    registry.setCompletionCallback(completion);
    const hint =
      'hint: Load the `workflow-authoring` skill for the script reference if you have not, fix the script, and retry.';

    const handle = await startRun(config, {
      script: 'throw new Error("boom")',
      runInBackground: true,
      dispatch: unused,
      authoringHint: hint,
    });
    await handle.completion;
    await vi.waitFor(() => expect(completion).toHaveBeenCalled());

    const modelText = completion.mock.calls[0][1] as string;
    const recovery = modelText.slice(
      modelText.indexOf('<recovery>'),
      modelText.indexOf('</recovery>'),
    );
    expect(recovery).toContain(hint);
  });

  // Clients draw the declared phases from the start of a run, so the entry
  // carries the script's meta before the script reaches any phase.
  //
  // 日本語
  // クライアントは開始時から宣言済みのフェーズを表示するので、
  // スクリプトがどのフェーズにも到達していない時点から、記録にその meta を含めます。
  it('registers the script meta before the first phase starts', async () => {
    const { config, registry } = await storedConfig();
    let release: ((value: string) => void) | undefined;
    const handle = await startRun(config, {
      script:
        "export const meta = { name: 'plan', description: 'plan', phases: [{ title: 'Review', detail: 'read' }, { title: 'Fix' }] }; phase('Review'); return await agent('read');",
      dispatch: () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    });

    expect(registry.get(handle.runId)?.meta).toMatchObject({
      name: 'plan',
      phases: [{ title: 'Review', detail: 'read' }, { title: 'Fix' }],
    });
    await vi.waitFor(() => expect(release).toBeDefined());
    release?.('done');
    expect((await handle.completion).ok).toBe(true);
  });

  // The Workflow tool shows the user the file a `scriptPath` or `name` call
  // loads, then hands that same read to the runner. Reading the path again
  // here would run whatever the file holds by then, not what was approved.
  //
  // 日本語
  // Workflow ツールは scriptPath または name で読み込んだファイルをユーザーに表示し、
  // そのときに読み込んだ内容をランナーに渡します。
  // ランナーがパスから読み直すと、承認した内容から変わっていないことを保証できません。
  it('runs the script a caller already loaded instead of reading scriptPath again', async () => {
    const { config, registry } = await storedConfig();
    resolveSavedWorkflowScriptMock.mockClear();

    const handle = await startRun(config, {
      scriptPath: '/saved/audit.js',
      loadScript: async () =>
        savedWorkflow('audit', '/saved/audit.js', "return 'approved';"),
    });
    const settlement = await handle.completion;

    expect(settlement.ok && settlement.outcome.result).toBe('approved');
    expect(resolveSavedWorkflowScriptMock).not.toHaveBeenCalled();
    expect(handle.scriptPath).toBe('/saved/audit.js');
    expect(registry.get(handle.runId)?.workflowName).toBe('audit');
  });

  // A model call in a name-only session refuses nesting by path; the Workflow
  // tool asks for that per call, so a host's own run — same session, no flag —
  // nests freely. Any other malformed ref reaches the resolver untouched.
  //
  // 日本語
  // 名前だけを許可するセッションでモデルから呼ぶと、パスによる入れ子を拒否します。
  // Workflow ツールは呼び出しごとにこの制限を指定するため、同じセッションでも
  // フラグのないホスト自身の実行では入れ子を許可します。ほかの不正な参照はそのまま解決処理へ渡します。
  it('refuses a nested workflow({scriptPath}) only for a call that asks it to', async () => {
    const nested = savedWorkflow(
      'audit',
      '/saved/audit.js',
      "return 'nested';",
    );
    for (const restrict of [true, false]) {
      const { config, registry } = configWithRegistry();
      // Locked either way: the flag, not the session, decides.
      //
      // 日本語
      // どちらも制限付きのセッションで、挙動の違いは呼び出しのフラグで決まります。
      Object.assign(config, { isWorkflowNameOnly: () => true });
      stubStorage(config, await makeStorageRoot());
      resolveSavedWorkflowScriptMock.mockReset();
      resolveSavedWorkflowScriptMock.mockResolvedValue(nested);

      const byPath = await startRun(config, {
        script: "return await workflow({ scriptPath: '/saved/audit.js' });",
        dispatch: unused,
        ...(restrict ? { restrictNestedScriptPaths: true } : {}),
      });
      const pathSettlement = await byPath.completion;
      if (restrict) {
        expect(pathSettlement.ok).toBe(false);
        expect(!pathSettlement.ok && pathSettlement.message).toContain(
          "workflow({scriptPath}): this session restricts workflows to named workflows (tools.workflowNameOnly) — nest with workflow('<name>') instead.",
        );
        expect(resolveSavedWorkflowScriptMock).not.toHaveBeenCalled();
      } else {
        expect(pathSettlement.ok && pathSettlement.outcome.result).toBe(
          'nested',
        );
      }
      expect(registry.get(byPath.runId)).not.toHaveProperty('resumeName');

      const byName = await startRun(config, {
        script: "return await workflow('audit');",
        dispatch: unused,
        ...(restrict ? { restrictNestedScriptPaths: true } : {}),
      });
      const nameSettlement = await byName.completion;
      expect(nameSettlement.ok && nameSettlement.outcome.result).toBe('nested');
      expect(resolveSavedWorkflowScriptMock).toHaveBeenCalledWith(
        'audit',
        config,
      );
    }
  });

  // The pinned-script host (the managed workflow child) runs only the bytes
  // its pin examined: every nested resolution is refused — by name, through
  // an alias, or through the global — whatever the lexical scan missed.
  //
  // 日本語
  // スクリプトを固定するホストであるマネージドワークフローの子プロセスは、
  // 固定時に検査した内容だけを実行します。入れ子の解決は経路を問わず全て拒否します。
  // 名前、別名、グローバル関数のいずれでも拒否し、字句検査だけでは見つからない場合も制限します。
  it('refuses every nested resolution for a launch that pinned its script', async () => {
    const nested = savedWorkflow(
      'audit',
      '/saved/audit.js',
      "return 'nested';",
    );
    for (const script of [
      "return await workflow('audit');",
      "const w = workflow; return await w('audit');",
      "return await globalThis.workflow('audit');",
    ]) {
      const { config } = configWithRegistry();
      stubStorage(config, await makeStorageRoot());
      resolveSavedWorkflowScriptMock.mockReset();
      resolveSavedWorkflowScriptMock.mockResolvedValue(nested);

      const handle = await startRun(config, {
        script,
        dispatch: unused,
        refuseNestedWorkflows: true,
      });
      const settlement = await handle.completion;

      expect(settlement.ok).toBe(false);
      expect(!settlement.ok && settlement.message).toContain(
        'workflow(): nested workflow runs are unavailable here; this run executes only its pinned script.',
      );
      expect(resolveSavedWorkflowScriptMock).not.toHaveBeenCalled();
    }
  });

  it('leaves a malformed nested ref to the resolver under the restriction', async () => {
    const { config } = await storedConfig();
    resolveSavedWorkflowScriptMock.mockReset();
    resolveSavedWorkflowScriptMock.mockRejectedValue(
      new Error(
        'workflow() expects a workflow name (string) or {scriptPath: string}.',
      ),
    );

    const handle = await startRun(config, {
      script: 'return await workflow(42);',
      dispatch: unused,
      restrictNestedScriptPaths: true,
    });
    const settlement = await handle.completion;

    expect(resolveSavedWorkflowScriptMock).toHaveBeenCalledWith(42, config);
    expect(!settlement.ok && settlement.message).toContain(
      'workflow() expects a workflow name',
    );
    expect(!settlement.ok && settlement.message).not.toContain(
      'tools.workflowNameOnly',
    );
  });

  // The name a locked session resumes by must lead back to the script that
  // ran. The runner checks once, as the run starts.
  //
  // 日本語
  // 制限付きセッションで名前を使って再開する際、その名前が元のスクリプトを指す必要があります。
  // ランナーは開始時に一回だけ確認します。
  it('records a resume name only when the name resolves to the script that ran', async () => {
    const root = await makeStorageRoot();
    const ran = path.join(root, 'audit.js');
    const other = path.join(root, 'other-audit.js');
    await fs.writeFile(ran, "return 'ran';", 'utf8');
    await fs.writeFile(other, "return 'other';", 'utf8');

    const start = async (nameOnly: boolean, resolvesTo: string) => {
      const { config, registry } = configWithRegistry();
      Object.assign(config, { isWorkflowNameOnly: () => nameOnly });
      stubStorage(config, root);
      resolveSavedWorkflowScriptMock.mockReset();
      resolveSavedWorkflowScriptMock.mockResolvedValue(
        savedWorkflow('audit', resolvesTo, "return 'ran';"),
      );
      const handle = await runSettled(config, {
        scriptPath: ran,
        loadScript: async () => savedWorkflow('audit', ran, "return 'ran';"),
        dispatch: unused,
      });
      return registry.get(handle.runId);
    };

    expect((await start(true, ran))?.resumeName).toBe('audit');
    expect(resolveSavedWorkflowScriptMock).toHaveBeenCalledWith(
      'audit',
      expect.anything(),
    );
    expect((await start(true, other))?.resumeName).toBeUndefined();
    const unlocked = await start(false, ran);
    expect(unlocked?.resumeName).toBeUndefined();
    expect(resolveSavedWorkflowScriptMock).not.toHaveBeenCalled();
  });

  async function generatedReview(script: string) {
    const { config, registry, root } = await storedConfig();
    const scriptPath = path.join(
      root,
      'generated',
      'review',
      'session',
      `qwen-review-0123456789-${createHash('sha256').update(script).digest('hex')}.js`,
    );
    await fs.mkdir(path.dirname(scriptPath), { recursive: true });
    await fs.writeFile(scriptPath, script);
    resolveSavedWorkflowScriptMock.mockResolvedValue({ scriptPath, script });
    return { config, registry, scriptPath };
  }

  it('dispatches a generated review through a ten-agent window before any result returns', async () => {
    vi.stubEnv('QWEN_CODE_MAX_WORKFLOW_CONCURRENCY', undefined);
    vi.stubEnv('QWEN_CODE_MAX_TOOL_CONCURRENCY', undefined);
    vi.stubEnv('QWEN_CODE_WORKFLOW_AGENT_MAX_TURNS', undefined);
    vi.stubEnv('QWEN_CODE_WORKFLOW_AGENT_MAX_MINUTES', undefined);
    vi.stubEnv('QWEN_REVIEW_DEADLINE_EPOCH', undefined);
    const { config, scriptPath } = await generatedReview(
      'return await parallel(args.map((p) => () => agent(p)));',
    );
    const started: string[] = [];
    const releases: Array<() => void> = [];
    createProductionDispatchMock.mockReturnValue(async (prompt: string) => {
      started.push(prompt);
      await new Promise<void>((resolve) => {
        releases.push(resolve);
      });
      return prompt;
    });
    const controller = new AbortController();
    try {
      const handle = await startRun(config, {
        scriptPath,
        args: Array.from({ length: 11 }, (_, i) => String(i)),
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(started).toHaveLength(10));
      expect(started).toEqual(Array.from({ length: 10 }, (_, i) => String(i)));
      expect(createProductionDispatchMock.mock.calls[0]?.[4]).toEqual({
        max_turns: 500,
        max_time_minutes: 100,
      });
      releases[0]!();
      await vi.waitFor(() => expect(started).toHaveLength(11));
      releases.forEach((release) => release());
      expect((await handle.completion).ok).toBe(true);
    } finally {
      controller.abort();
      releases.forEach((release) => release());
    }
  });

  it('hands the Workflow tool call id to the dispatch', async () => {
    const { config } = configWithRegistry();
    createProductionDispatchMock.mockReturnValue(async () => 'done');
    const handle = await startRun(config, {
      toolUseId: 'call_wf',
      script: "return await agent('read');",
    });
    expect((await handle.completion).ok).toBe(true);
    expect(createProductionDispatchMock.mock.calls[0]?.[6]).toBe('call_wf');
  });

  it('keeps an ordinary workflow on generic dispatch bounds despite review metadata', async () => {
    const { config } = configWithRegistry();
    createProductionDispatchMock.mockReturnValue(async () => 'done');
    const handle = await startRun(config, {
      script:
        "export const meta = { name: 'review-step-3a', description: 'review' }; return await agent('read');",
    });
    expect((await handle.completion).ok).toBe(true);
    expect(createProductionDispatchMock.mock.calls[0]?.[4]).toBeUndefined();
  });

  it('runs beyond the generic thirty-minute limit and aborts at the review limit', async () => {
    vi.stubEnv('QWEN_CODE_MAX_WORKFLOW_SECONDS', undefined);
    vi.stubEnv('QWEN_REVIEW_DEADLINE_EPOCH', undefined);
    const { config, registry, scriptPath } = await generatedReview(
      'await new Promise(() => {})',
    );
    vi.useFakeTimers();
    const handle = await startRun(config, { scriptPath, dispatch: unused });
    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    expect(registry.get(handle.runId)?.status).toBe('running');
    await vi.advanceTimersByTimeAsync((6 * 60 - 30) * 60 * 1000);
    expect((await handle.completion).ok).toBe(false);
    expect(registry.get(handle.runId)?.status).toBe('failed');
  });

  it('passes the registry approval bridge only to production dispatch', async () => {
    const production = configWithRegistry();
    const productionBridge = vi.spyOn(
      production.registry,
      'bridgeApprovalEvents',
    );
    createProductionDispatchMock.mockReturnValue(async () => 'done');

    const productionHandle = await startRun(production.config, {
      script: 'return await agent("work")',
      runInBackground: true,
    });
    await expect(productionHandle.completion).resolves.toMatchObject({
      ok: true,
    });

    const bridgeApprovalEvents = createProductionDispatchMock.mock
      .calls[0]?.[3] as
      | ((emitter: AgentEventEmitter, dispatchId?: string) => () => void)
      | undefined;
    expect(bridgeApprovalEvents).toEqual(expect.any(Function));
    const emitter = new AgentEventEmitter();
    const cleanup = vi.fn();
    productionBridge.mockReturnValue(cleanup);
    expect(bridgeApprovalEvents?.(emitter, 'dispatch-1')).toBe(cleanup);
    expect(productionBridge).toHaveBeenCalledWith(
      productionHandle.runId,
      emitter,
      'dispatch-1',
      production.registry.get(productionHandle.runId),
    );

    const injected = configWithRegistry();
    const injectedBridge = vi.spyOn(injected.registry, 'bridgeApprovalEvents');
    const injectedHandle = await startRun(injected.config, {
      script: 'return await agent("work")',
      dispatch: async () => 'injected',
    });
    await expect(injectedHandle.completion).resolves.toMatchObject({
      ok: true,
    });
    expect(createProductionDispatchMock).toHaveBeenCalledOnce();
    expect(injectedBridge).not.toHaveBeenCalled();
  });

  it('retains the original args needed to retry a failed run from its journal', async () => {
    const { config, registry } = configWithRegistry();
    const args = { target: 'web-shell', checks: ['correctness'] };
    const handle = await runSettled(config, {
      script: 'return args.target',
      args,
      runInBackground: true,
      dispatch: unused,
    });

    expect(registry.get(handle.runId)?.args).toEqual(args);
  });

  it('retains a saved workflow name when resuming with an inline script', async () => {
    const { config, registry } = configWithRegistry();
    resolveSavedWorkflowScriptMock.mockResolvedValueOnce(
      savedWorkflow('review', '/tmp/review.js', 'return "done"'),
    );
    const initial = await runSettled(config, {
      scriptPath: '/tmp/review.js',
      runInBackground: true,
      dispatch: unused,
    });

    await runSettled(config, {
      script: 'return "resumed"',
      resumeFromRunId: initial.runId,
      runInBackground: true,
      dispatch: unused,
    });

    expect(registry.get(initial.runId)?.workflowName).toBe('review');
  });

  it('records sandbox logs in the replay event ledger', async () => {
    const { config, registry } = configWithRegistry();
    const handle = await runSettled(config, {
      script: 'log("repository loaded"); return "done";',
      runInBackground: true,
      dispatch: unused,
    });

    expect(registry.get(handle.runId)?.events).toEqual([
      expect.objectContaining({
        type: 'log',
        message: 'repository loaded',
      }),
      expect.objectContaining({ type: 'workflow-completed' }),
    ]);
  });

  it('keeps a respawn diagnostic through final log replacement and telemetry', async () => {
    const { config, registry } = await storedConfig();
    const runId = 'wf_respawned';
    const key = deriveAgentKey(deriveArgsSeed(undefined), 'work', {
      label: 'scout',
    });
    vi.spyOn(WorkflowJournal.prototype, 'load').mockResolvedValueOnce(
      loadedJournal({
        started: new Map([
          [key, [{ type: 'started', key, agentId: 'agent-1' }]],
        ]),
      }),
    );

    const handle = await startRun(config, {
      script: `return await agent('work', { label: 'scout' });`,
      resumeFromRunId: runId,
      dispatch: async () => {
        throw new Error('provider failed before classification');
      },
    });

    await expect(handle.completion).resolves.toMatchObject({
      ok: true,
      outcome: { result: null },
    });
    const line =
      '[resume] respawning "scout": interrupted in a previous run (1 prior attempt)';
    expect(registry.get(runId)).toMatchObject({
      status: 'completed',
      agentsRespawned: 1,
      recentLogs: [line],
    });
    expect(
      registry
        .get(runId)
        ?.events.filter(
          (event) => event.type === 'log' && event.message === line,
        ),
    ).toHaveLength(1);
    expect(logWorkflowRunMock).toHaveBeenCalledWith(
      config,
      agentCounts(1, 1, 0, 1),
    );
  });

  it('keeps sandbox and registry phase projections equal for normalization-colliding titles', async () => {
    const { config, registry } = configWithRegistry();
    const handle = await startRun(config, {
      script:
        'phase("\\u001b[1mBuild\\u001b[0m");' +
        'phase("Build");' +
        'await agent("x", { phase: "\\u001b[1mBuild\\u001b[0m" });' +
        'return 1;',
      runInBackground: true,
      dispatch: unused,
    });

    const settlement = await handle.completion;

    expect(settlement.ok).toBe(true);
    const outcomePhases = settlement.ok ? settlement.outcome.phases : [];
    expect(registry.get(handle.runId)?.phases).toEqual(['Build']);
    expect(outcomePhases).toEqual(registry.get(handle.runId)?.phases);
  });

  it('records a journal retry as sourced from the same run', async () => {
    const { config, registry } = configWithRegistry();
    const runId = 'wf_1234abcd';
    const attempt = await tryWithWorkflowTaskMutation(
      getWorkflowTaskMutationKey(config, runId),
      () =>
        startRun(config, {
          script: 'return "retried"',
          resumeFromRunId: runId,
          runInBackground: true,
          dispatch: unused,
        }),
    );
    expect(attempt.acquired).toBe(true);
    if (!attempt.acquired) return;
    const handle = attempt.value;

    await handle.completion;

    expect(registry.get(runId)).toMatchObject({
      runId,
      sourceRunId: runId,
      startMode: 'retry',
    });
  });

  it('replays a readable journal when its advertised path cannot be created', async () => {
    const { config, registry } = await storedConfig();
    const runId = 'wf_1234abcd';
    const key = deriveAgentKey(deriveArgsSeed(undefined), 'work', {});
    vi.spyOn(WorkflowJournal.prototype, 'load').mockResolvedValueOnce(
      loadedJournal({
        results: new Map([
          [key, { type: 'result', key, agentId: 'agent-1', result: 'cached' }],
        ]),
      }),
    );
    vi.spyOn(WorkflowJournal.prototype, 'ensureExists').mockResolvedValueOnce(
      false,
    );
    const dispatch = vi.fn(async () => 'live');

    const handle = await startRun(config, {
      script: 'return await agent("work")',
      resumeFromRunId: runId,
      dispatch,
    });

    await expect(handle.completion).resolves.toMatchObject({
      ok: true,
      outcome: { result: 'cached' },
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(handle.journalPath).toBeUndefined();
    expect(registry.get(runId)?.journalPath).toBeUndefined();
    expect(logWorkflowRunMock).toHaveBeenCalledWith(
      config,
      agentCounts(1, 0, 1, 0),
    );
  });

  it('cancels a pending background resume before registration', async () => {
    const { config, registry, root } = await storedConfig();
    const runId = 'wf_1234abcd';
    let resolveLoad: ((loaded: JournalLoadResult) => void) | undefined;
    const loadSpy = vi
      .spyOn(WorkflowJournal.prototype, 'load')
      .mockImplementationOnce(
        () =>
          new Promise<JournalLoadResult>((resolve) => {
            resolveLoad = resolve;
          }),
      );
    const start = startRun(config, {
      script: 'return "retried"',
      resumeFromRunId: runId,
      runInBackground: true,
      dispatch: unused,
    });

    try {
      await vi.waitFor(() => expect(registry.isStarting(runId)).toBe(true));
      expect(registry.get(runId)).toBeUndefined();

      await vi.waitFor(() => expect(resolveLoad).toBeDefined());
      registry.abortAll();
      resolveLoad!(EMPTY_LOADED_JOURNAL);

      await expect(start).rejects.toThrow('Workflow start was cancelled.');
      expect(registry.isStarting(runId)).toBe(false);
      expect(registry.get(runId)).toBeUndefined();
      await expect(fs.readdir(inlineDir(root))).rejects.toThrow();
    } finally {
      resolveLoad?.(EMPTY_LOADED_JOURNAL);
      await start.catch(() => undefined);
      loadSpy.mockRestore();
    }
  });

  // A fresh run's `launched` record is queued without being awaited. A start
  // cancelled while it is still in flight fails on the next synchronous check
  // and removes the journal; the removal has to wait for that append, or the
  // append lands afterwards and leaves a run id that never registered with a
  // non-empty journal, which a later resume would accept.
  //
  // 日本語
  // 新しい実行の launched レコードは、完了を待たずにキューに入れます。
  // その書き込み中に開始をキャンセルすると、次の同期的な検査で開始に失敗し、
  // ジャーナルを削除します。削除は追記を待つ必要があります。
  // 待たないと追記が後から完了し、レジストリに登録しなかった実行 ID に
  // 空でないジャーナルが残り、後の再開時に受理されてしまいます。
  it('leaves no journal behind when a start is cancelled with its launch record in flight', async () => {
    const { config, registry, root } = await storedConfig();
    resolveSavedWorkflowScriptMock.mockResolvedValueOnce(
      savedWorkflow('audit', '/tmp/audit.js', 'return await agent("work")'),
    );
    // The real append, a beat late, so it is still in flight when the start
    // fails and cleans up.
    //
    // 日本語
    // 実際の追記をわずかに遅らせ、開始の失敗で後片付けする時点でも
    // 書き込みが進行中になるようにします。
    const { writeLine } = await vi.importActual<
      typeof import('../../utils/jsonl-utils.js')
    >('../../utils/jsonl-utils.js');
    let appendSettled!: () => void;
    const appended = new Promise<void>((resolve) => {
      appendSettled = resolve;
    });
    writeLineMock.mockImplementation(async (file: string, entry: unknown) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      try {
        await writeLine(file, entry);
      } finally {
        appendSettled();
      }
    });
    // The cancel lands while the journal is being created, so the launch
    // record is queued and the very next check fails the start.
    //
    // 日本語
    // ジャーナルを作成中にキャンセルするため、起動レコードはキューに入り、
    // 直後の検査で開始に失敗します。
    const ensureExists = WorkflowJournal.prototype.ensureExists;
    vi.spyOn(WorkflowJournal.prototype, 'ensureExists').mockImplementationOnce(
      async function (this: WorkflowJournal) {
        const created = await ensureExists.call(this);
        registry.abortAll();
        return created;
      },
    );
    const dispatch = vi.fn(async () => 'live');

    await expect(
      startRun(config, {
        scriptPath: '/tmp/audit.js',
        runInBackground: true,
        dispatch,
      }),
    ).rejects.toThrow('Workflow start was cancelled.');
    await appended;

    // The launch record was really written; it just must not outlive the
    // cleanup.
    //
    // 日本語
    // 起動レコードを実際に書き込みます。ただし、後片付けが完了した後まで
    // 残ってはいけません。
    expect(writeLineMock).toHaveBeenCalledTimes(1);
    expect(writeLineMock.mock.calls[0][1]).toEqual({
      type: 'launched',
      version: 1,
    });
    expect(dispatch).not.toHaveBeenCalled();
    await expect(fs.readdir(root)).resolves.toEqual([]);
  });

  it('rejects a cancellation that lands while the inline script is persisted', async () => {
    const { config, registry, root } = await storedConfig();
    const persist = holdNextPersist(root, true);
    const start = startRun(config, {
      script: 'return "done"',
      runInBackground: true,
      dispatch: unused,
    });

    await vi.waitFor(() =>
      expect(registry.listStartingRunIds()).toHaveLength(1),
    );
    const runId = registry.listStartingRunIds()[0]!;
    await vi.waitFor(() => expect(persist.release).toBeDefined());
    expect(registry.cancelStarting(runId)).toBe(true);
    persist.release!();

    await expect(start).rejects.toBeInstanceOf(WorkflowStartCancelledError);
    expect(registry.get(runId)).toBeUndefined();
    await expect(
      fs.access(path.join(inlineDir(root), `${runId}.js`)),
    ).rejects.toThrow();
    await expect(
      fs.access(path.join(root, runId, 'journal.jsonl')),
    ).rejects.toThrow();
  });

  // Starts a background resume of `runId`, cancels it while its inline script
  // is being persisted, and expects the start to reject as cancelled.
  //
  // 日本語
  // runId をバックグラウンドで再開し、インラインスクリプトを保存中にキャンセルします。
  // キャンセルによって開始が失敗することを確認します。
  async function cancelResumeWhilePersisting(
    config: Config,
    registry: WorkflowRunRegistry,
    root: string,
    runId: string,
  ) {
    const persist = holdNextPersist(root);
    const resume = startRun(config, {
      script: 'return "never ran"',
      resumeFromRunId: runId,
      runInBackground: true,
      dispatch: unused,
    });
    await vi.waitFor(() => expect(persist.release).toBeDefined());
    expect(registry.cancelStarting(runId)).toBe(true);
    persist.release!();
    await expect(resume).rejects.toBeInstanceOf(WorkflowStartCancelledError);
  }

  it('restores resume artifacts when cancellation lands before registration', async () => {
    const { config, registry, root } = await storedConfig();
    const initial = await runSettled(config, {
      script: 'return "original"',
      dispatch: unused,
    });
    const journalPath = initial.journalPath!;
    const scriptPath = initial.scriptPath!;
    const journalBefore = await fs.readFile(journalPath, 'utf8');

    await cancelResumeWhilePersisting(config, registry, root, initial.runId);
    await expect(fs.readFile(scriptPath, 'utf8')).resolves.toBe(
      'return "original"',
    );
    await expect(fs.readFile(journalPath, 'utf8')).resolves.toBe(journalBefore);
  });

  // After a restart there is no registry entry to restore the script from;
  // the run's snapshot is what still holds it. Without reading it, a resume
  // that failed to start left the original run's copy overwritten by the
  // script of the attempt that never ran.
  //
  // 日本語
  // 再起動後はレジストリにスクリプトを復元できる項目がなく、
  // 実行のスナップショットにだけ残ります。これを読み込まなければ、
  // 開始に失敗した再開処理が、元の実行のスクリプトを
  // 一度も実行されなかった試行のスクリプトで上書きしたままになります。
  it('restores the original inline script from its snapshot when a resume fails to start after a restart', async () => {
    const root = await makeStorageRoot();
    const first = configWithRegistry();
    stubStorage(first.config, root);
    const initial = await runSettled(first.config, {
      script: 'return "original"',
      dispatch: unused,
    });
    const scriptPath = initial.scriptPath!;

    // A second process: fresh registry, same storage, the run in a snapshot.
    //
    // 日本語
    // 二つ目のプロセスです。新規のレジストリで同じストレージを使い、実行はスナップショットに残っています。
    const { config, registry } = configWithRegistry();
    stubStorage(config, root);
    readWorkflowSnapshotMock.mockResolvedValueOnce({
      runId: initial.runId,
      script: 'return "original"',
    });

    await cancelResumeWhilePersisting(config, registry, root, initial.runId);
    expect(readWorkflowSnapshotMock).toHaveBeenCalledTimes(1);
    await expect(fs.readFile(scriptPath, 'utf8')).resolves.toBe(
      'return "original"',
    );
  });

  it.each([
    [true, true, false, true],
    // A headless run waits for a background run's completion, and an ACP
    // session (Web Shell, IDE clients) delivers it too: both report
    // non-interactive and still resume in the background.
    //
    // 日本語
    // ヘッドレス実行はバックグラウンド実行の完了を待ちます。Web Shell や IDE クライアントの ACP セッションでも
    // 完了の通知を届けます。どちらも非対話として報告しますが、
    // バックグラウンドでの再開に対応します。
    [true, false, false, true],
    [true, false, true, true],
    [true, true, true, true],
    [false, true, false, false],
    [false, false, true, false],
  ])(
    'records resumeInBackground for background=%s interactive=%s zed=%s',
    async (background, interactive, zed, expected) => {
      const { config, registry } = configWithRegistry();
      Object.assign(config, {
        isInteractive: () => interactive,
        getExperimentalZedIntegration: () => zed,
        isWorkflowsEnabled: () => true,
        isTrustedFolder: () => true,
      });

      const handle = await runSettled(config, {
        script: 'return "done"',
        runInBackground: background,
        dispatch: unused,
      });

      expect(registry.get(handle.runId)?.resumeInBackground).toBe(expected);
    },
  );

  it('cancels a pending background script load before registration', async () => {
    const { config, registry } = await storedConfig();
    let finishLoad:
      | ((saved: { name: string; script: string; scriptPath: string }) => void)
      | undefined;
    resolveSavedWorkflowScriptMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishLoad = resolve;
        }),
    );
    const start = startRun(config, {
      scriptPath: '/tmp/review.js',
      runInBackground: true,
      dispatch: unused,
    });
    const saved = {
      name: 'review',
      script: 'return "done"',
      scriptPath: '/tmp/review.js',
    };

    try {
      await vi.waitFor(() =>
        expect(resolveSavedWorkflowScriptMock).toHaveBeenCalledOnce(),
      );
      expect(registry.hasRunningEntries()).toBe(true);
      expect(registry.list()).toEqual([]);

      registry.abortAll();
      finishLoad?.(saved);

      await expect(start).rejects.toThrow('Workflow start was cancelled.');
      // Typed, not a bare Error: the tool maps this to its "cancelled
      // before it could start" result even when the caller's own signal
      // is still live.
      //
      // 日本語
      // 専用の型を持つエラーです。呼び出し元のシグナルが中断されていなくても、
      // ツールはこの型を「cancelled before it could start」の結果に変換します。
      // 呼び出し元の中断とは別に、ワークフロー自身の開始前キャンセルを伝えられます。
      await expect(start).rejects.toBeInstanceOf(WorkflowStartCancelledError);
      expect(registry.hasRunningEntries()).toBe(false);
      expect(registry.list()).toEqual([]);
    } finally {
      finishLoad?.(saved);
      await start.catch(() => undefined);
    }
  });

  it.each([true, false])(
    'lets cancelBackgroundRuns stop a starting run only when it is backgrounded (background=%s)',
    async (runInBackground) => {
      const { config, registry } = await storedConfig();
      let finishLoad:
        | ((saved: {
            name: string;
            script: string;
            scriptPath: string;
          }) => void)
        | undefined;
      resolveSavedWorkflowScriptMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishLoad = resolve;
          }),
      );
      const start = startRun(config, {
        scriptPath: '/tmp/review.js',
        runInBackground,
        dispatch: unused,
      });
      const saved = {
        name: 'review',
        script: 'return "done"',
        scriptPath: '/tmp/review.js',
      };

      try {
        await vi.waitFor(() =>
          expect(resolveSavedWorkflowScriptMock).toHaveBeenCalledOnce(),
        );
        expect(registry.cancelBackgroundRuns(Date.now())).toHaveLength(
          runInBackground ? 1 : 0,
        );
        finishLoad?.(saved);
        if (runInBackground) {
          await expect(start).rejects.toBeInstanceOf(
            WorkflowStartCancelledError,
          );
          expect(registry.list()).toEqual([]);
        } else {
          await expect(start).resolves.toBeDefined();
        }
      } finally {
        finishLoad?.(saved);
        const handle = await start.catch(() => undefined);
        registry.abortAll();
        // The background=false arm starts a real run whose checkpoint write
        // is still in flight after `start` resolves. Wait for the settlement
        // (it drains the journal and the checkpoint write) before afterEach
        // removes the storage root, or the recursive rm races the late write
        // and fails with ENOTEMPTY under load.
        //
        // 日本語
        // background=false の分岐は実際にワークフローを開始します。
        // start が解決しても、チェックポイントの書き込みは進行中です。
        // afterEach がストレージルートを消す前に、ジャーナルとチェックポイントを書き出す完了処理を待ちます。
        // 待たないと再帰的な rm が遅れている書き込みと競合し、
        // 負荷がかかった際に ENOTEMPTY で失敗します。
        await handle?.completion.catch(() => undefined);
      }
    },
  );

  it('rejects a direct resume while history mutation owns the run', async () => {
    const { config, registry } = configWithRegistry();
    const runId = 'wf_1234abcd';
    let releaseClaim: (() => void) | undefined;
    let claimReady: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => {
      claimReady = resolve;
    });
    const claim = tryWithWorkflowTaskMutation(
      getWorkflowTaskMutationKey(config, runId),
      async () => {
        claimReady?.();
        await new Promise<void>((resolve) => {
          releaseClaim = resolve;
        });
      },
    );
    await ready;
    const loadSpy = vi.spyOn(WorkflowJournal.prototype, 'load');

    try {
      await expect(
        startRun(config, {
          script: 'return "retried"',
          resumeFromRunId: runId,
          runInBackground: true,
          dispatch: unused,
        }),
      ).rejects.toThrow(`Workflow run ${runId} is already being modified.`);
      expect(loadSpy).not.toHaveBeenCalled();
      expect(registry.isStarting(runId)).toBe(false);
      expect(registry.get(runId)).toBeUndefined();
    } finally {
      releaseClaim?.();
      await claim;
      loadSpy.mockRestore();
    }
  });

  it('keeps one registry-owned handle through exactly-once completion', async () => {
    const { config, registry } = configWithRegistry();
    const observed = observeSettlement(registry);
    const held = heldDispatch();
    const caller = new AbortController();
    const handle = await startRun(config, {
      signal: caller.signal,
      script: 'return await agent("work")',
      dispatch: held.dispatch,
    });

    expect(registry.getHandle(handle.runId)).toBe(handle);
    expect(registry.get(handle.runId)?.status).toBe('running');

    await vi.waitFor(() => expect(held.resolve).toBeDefined());
    held.resolve?.('done');

    const first = await handle.completion;
    const second = await handle.completion;
    expect(first).toBe(second);
    expect(first.ok).toBe(true);
    expect(registry.get(handle.runId)?.status).toBe('completed');
    expect(registry.getHandle(handle.runId)).toBeUndefined();
    expect(writeWorkflowSnapshotMock).toHaveBeenCalledOnce();
    expect(logWorkflowRunMock).toHaveBeenCalledOnce();
    expect(observed.terminalStatuses).toEqual(['completed']);
    expect(observed.abortCount()).toBe(1);

    caller.abort();
    registry.cancel(handle.runId, Date.now());
    expect(registry.get(handle.runId)?.status).toBe('completed');
    expect(writeWorkflowSnapshotMock).toHaveBeenCalledOnce();
    expect(logWorkflowRunMock).toHaveBeenCalledOnce();
    expect(observed.terminalStatuses).toEqual(['completed']);
    expect(observed.abortCount()).toBe(1);
  });

  it('notifies the registry when the terminal snapshot is persisted', async () => {
    const { config, registry } = configWithRegistry();
    writeWorkflowSnapshotMock.mockResolvedValue(true);
    const notify = vi.spyOn(registry, 'notifySnapshotPersisted');
    const handle = await runOk(config, {
      script: 'return await agent("work")',
      dispatch: async () => 'done',
    });

    expect(writeWorkflowSnapshotMock).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(handle.runId);
  });

  it('passes the storage snapshot destination into a truncated completion', async () => {
    const { config, registry } = configWithRegistry();
    const root = await makeStorageRoot();
    stubStorage(config, root);
    const completion = vi.fn();
    registry.setCompletionCallback(completion);
    const handle = await WorkflowRunner.start({
      config,
      signal: new AbortController().signal,
      script: 'return "x".repeat(30_000)',
      args: undefined,
      notifyOnCompletion: true,
    });
    await expect(handle.completion).resolves.toMatchObject({ ok: true });
    expect(completion).toHaveBeenCalledOnce();
    const model = completion.mock.calls[0][1] as string;
    expect(model).toContain(path.join(root, `${handle.runId}.json`));
    expect(model).toContain('after finalization (if persistence succeeds)');
  });

  it('does not notify when the snapshot write fails', async () => {
    const { config, registry } = configWithRegistry();
    writeWorkflowSnapshotMock.mockResolvedValue(false);
    const notify = vi.spyOn(registry, 'notifySnapshotPersisted');
    await runOk(config, {
      script: 'return await agent("work")',
      dispatch: async () => 'done',
    });

    expect(writeWorkflowSnapshotMock).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
  });

  it('settles failure and caller cancellation through the same owner', async () => {
    const failed = configWithRegistry();
    const failedObserved = observeSettlement(failed.registry);
    const failedHandle = await startRun(failed.config, {
      script: 'throw new Error("boom")',
      dispatch: unused,
    });
    const failedResult = await failedHandle.completion;
    expect(failedResult.ok).toBe(false);
    expect(failed.registry.get(failedHandle.runId)?.status).toBe('failed');
    expect(failedObserved.terminalStatuses).toEqual(['failed']);
    expect(failedObserved.abortCount()).toBe(1);

    const cancelled = configWithRegistry();
    const cancelledObserved = observeSettlement(cancelled.registry);
    const caller = new AbortController();
    const { held, handle: cancelledHandle } = await startHeld(
      cancelled.config,
      { signal: caller.signal },
    );
    caller.abort();
    held.reject?.(new Error('aborted'));
    const cancelledResult = await cancelledHandle.completion;
    expect(cancelledResult.ok).toBe(false);
    expect(cancelled.registry.get(cancelledHandle.runId)?.status).toBe(
      'cancelled',
    );
    expect(cancelledObserved.terminalStatuses).toEqual(['cancelled']);
    expect(cancelledObserved.abortCount()).toBe(1);

    expect(writeWorkflowSnapshotMock).toHaveBeenCalledTimes(2);
    expect(logWorkflowRunMock).toHaveBeenCalledTimes(2);
  });

  it('records caller-aborted dispatches as cancelled', async () => {
    const { config, registry } = configWithRegistry();
    const caller = new AbortController();
    const { held, handle } = await startHeld(config, { signal: caller.signal });

    caller.abort();
    held.reject?.(new Error('Request was aborted'));
    await handle.completion;

    expect(registry.get(handle.runId)?.dispatches).toEqual([
      expect.objectContaining({ status: 'cancelled' }),
    ]);
    expect(registry.get(handle.runId)?.dispatches[0]).not.toHaveProperty(
      'error',
    );
    expect(registry.get(handle.runId)?.events).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'dispatch-failed' }),
      ]),
    );
  });

  it('keeps background runs alive after the caller turn ends', async () => {
    const { config, registry } = configWithRegistry();
    const observed = observeSettlement(registry);
    const caller = new AbortController();
    const { held, handle } = await startHeld(config, {
      signal: caller.signal,
      runInBackground: true,
    });

    caller.abort();
    expect(observed.abortCount()).toBe(0);
    expect(registry.get(handle.runId)?.status).toBe('running');

    held.resolve?.('done');
    await expect(handle.completion).resolves.toMatchObject({ ok: true });
    expect(registry.get(handle.runId)?.status).toBe('completed');
    expect(observed.terminalStatuses).toEqual(['completed']);
    expect(observed.abortCount()).toBe(1);
  });

  it('persists terminal runs without live fire-and-forget dispatches', async () => {
    const { config, registry } = configWithRegistry();
    let snapshotDispatchStatuses: string[] | undefined;
    writeWorkflowSnapshotMock.mockImplementation(
      (_config, snapshotEntry: WorkflowTask) => {
        snapshotDispatchStatuses = snapshotEntry.dispatches.map(
          (dispatch) => dispatch.status,
        );
        return Promise.resolve();
      },
    );
    const handle = await runOk(config, {
      script: 'agent("fire and forget"); return "done"',
      runInBackground: true,
      dispatch: () => new Promise<string>(() => undefined),
    });

    expect(registry.get(handle.runId)).toMatchObject({ status: 'completed' });
    expect(snapshotDispatchStatuses).toEqual(['cancelled']);
    expect(registry.get(handle.runId)?.dispatches).toEqual([
      expect.objectContaining({ status: 'cancelled' }),
    ]);
  });

  it.each([true, false])(
    'drains journal writes before releasing persistence with registry=%s',
    async (withRegistry) => {
      const { config, registry } = configWithRegistry();
      if (!withRegistry) {
        Object.assign(config, { getWorkflowRunRegistry: () => undefined });
      }
      stubStorage(config, await makeStorageRoot());
      let releaseWrite: (() => void) | undefined;
      writeLineMock.mockImplementation(
        (_file: string, record: { type: string }) =>
          record.type === 'result'
            ? new Promise<void>((resolve) => {
                releaseWrite = resolve;
              })
            : Promise.resolve(),
      );
      const handle = await WorkflowRunner.start({
        config,
        signal: new AbortController().signal,
        script: 'return await agent("work")',
        args: undefined,
        dispatch: async () => 'done',
      });
      let settled = false;
      void handle.completion.then(() => {
        settled = true;
      });
      try {
        await vi.waitFor(() => expect(releaseWrite).toBeDefined());
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(settled).toBe(false);
        expect(isWorkflowRunPersistenceActive(config, handle.runId)).toBe(true);
        if (withRegistry) {
          expect(registry.getHandle(handle.runId)).toBe(handle);
          await vi.waitFor(async () => {
            expect(
              await readWorkflowCheckpoint(config, handle.runId),
            ).toBeDefined();
          });
        }
      } finally {
        releaseWrite?.();
        await handle.completion;
      }
      expect(isWorkflowRunPersistenceActive(config, handle.runId)).toBe(false);
      expect(registry.getHandle(handle.runId)).toBeUndefined();
      expect(
        await readWorkflowCheckpoint(config, handle.runId),
      ).toBeUndefined();
    },
  );

  it('freezes snapshot and telemetry before late dispatches drain', async () => {
    const { config, registry } = await storedConfig();
    // The run's `launched` record is let through; every write after it is
    // held, so the one held write is the agent's `started` line.
    //
    // 日本語
    // ワークフローの launched レコードの書き込みは通し、それより後の書き込みを全て保留します。
    // 保留される一件は、エージェントの started の行です。
    writeLineMock.mockResolvedValueOnce(undefined);
    writeLineMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          journalWrites.push(resolve);
        }),
    );
    let snapshotAgentsCompleted: number | undefined;
    writeWorkflowSnapshotMock.mockImplementation((_config, entry) => {
      snapshotAgentsCompleted = entry.agentsCompleted;
      return Promise.resolve();
    });
    const held = heldDispatch();

    const handle = await startRun(config, {
      script: 'agent("fire and forget"); return "done"',
      runInBackground: true,
      dispatch: held.dispatch,
    });

    await vi.waitFor(() => {
      expect(registry.get(handle.runId)?.status).toBe('completed');
      expect(journalWrites).toHaveLength(1);
    });
    held.resolve?.('late result');
    await vi.waitFor(() =>
      expect(registry.get(handle.runId)?.agentsCompleted).toBe(1),
    );
    expect(await settlesWithinATick(handle.completion)).toBe(false);
    journalWrites[0]?.();
    await expect(handle.completion).resolves.toMatchObject({ ok: true });

    const telemetry = logWorkflowRunMock.mock.calls[0]?.[1] as
      | { agents_completed: number }
      | undefined;
    expect(telemetry?.agents_completed).toBe(0);
    expect(snapshotAgentsCompleted).toBe(0);
    for (const resolve of journalWrites) resolve();
  });

  it('holds an in-flight agent result until a paused run resumes', async () => {
    const { config, registry } = configWithRegistry();
    const { held, handle } = await startHeld(config, { runInBackground: true });

    expect(registry.pause(handle.runId)).toBe(true);
    expect(registry.get(handle.runId)?.status).toBe('pausing');
    held.resolve?.('done');
    await vi.waitFor(() =>
      expect(registry.get(handle.runId)?.status).toBe('paused'),
    );
    expect(await settlesWithinATick(handle.completion)).toBe(false);

    expect(registry.resume(handle.runId)).toBe(true);
    await expect(handle.completion).resolves.toMatchObject({ ok: true });
    expect(registry.get(handle.runId)?.status).toBe('completed');
  });

  it('holds an in-flight agent rejection until a paused run resumes', async () => {
    const { config, registry } = configWithRegistry();
    const { held, handle } = await startHeld(config, { runInBackground: true });

    registry.pause(handle.runId);
    held.reject?.(new Error('agent failed'));
    await vi.waitFor(() =>
      expect(registry.get(handle.runId)?.status).toBe('paused'),
    );
    expect(await settlesWithinATick(handle.completion)).toBe(false);

    registry.resume(handle.runId);
    await expect(handle.completion).resolves.toMatchObject({
      ok: true,
      outcome: { result: null },
    });
    expect(registry.get(handle.runId)?.status).toBe('completed');
  });

  it('keeps queued agents stopped while pausing and starts them after resume', async () => {
    vi.stubEnv('QWEN_CODE_MAX_WORKFLOW_CONCURRENCY', '1');
    const { config, registry } = configWithRegistry();
    const started: string[] = [];
    const finishes = new Map<string, (value: string) => void>();
    const handle = await startRun(config, {
      script: `return await parallel([
          async () => {
            await agent("first");
            // Chain a follow-up dispatch off the first result: if the pause
            // gate ever delivered that result early, the chained agent is
            // issued during the pause and bumps the dispatched counter below.
            return await agent("first-follow-up");
          },
          () => agent("second"),
        ])`,
      runInBackground: true,
      dispatch: (prompt) =>
        new Promise<string>((resolve) => {
          started.push(prompt);
          finishes.set(prompt, resolve);
        }),
    });
    await vi.waitFor(() => expect(started).toEqual(['first']));

    expect(registry.pause(handle.runId)).toBe(true);
    finishes.get('first')?.('first done');
    await vi.waitFor(() =>
      expect(registry.get(handle.runId)?.status).toBe('paused'),
    );
    expect(started).toEqual(['first']);
    expect(registry.get(handle.runId)).toMatchObject({
      agentsDispatched: 2,
      agentsCompleted: 1,
    });
    expect(await settlesWithinATick(handle.completion)).toBe(false);

    expect(registry.resume(handle.runId)).toBe(true);
    await vi.waitFor(() => expect(started).toEqual(['first', 'second']));
    finishes.get('second')?.('second done');
    await vi.waitFor(() =>
      expect(started).toEqual(['first', 'second', 'first-follow-up']),
    );
    finishes.get('first-follow-up')?.('follow-up done');
    await expect(handle.completion).resolves.toMatchObject({ ok: true });
  });

  it('cancels a paused run without starting queued agents or deadlocking', async () => {
    vi.stubEnv('QWEN_CODE_MAX_WORKFLOW_CONCURRENCY', '1');
    const { config, registry } = configWithRegistry();
    const started: string[] = [];
    let finishFirst: ((value: string) => void) | undefined;
    const handle = await startRun(config, {
      script: `return await parallel([
          () => agent("first"),
          () => agent("second"),
        ])`,
      runInBackground: true,
      dispatch: (prompt) =>
        new Promise<string>((resolve) => {
          started.push(prompt);
          if (prompt === 'first') finishFirst = resolve;
        }),
    });
    await vi.waitFor(() => expect(started).toEqual(['first']));
    registry.pause(handle.runId);
    finishFirst?.('first done');
    await vi.waitFor(() =>
      expect(registry.get(handle.runId)?.status).toBe('paused'),
    );

    registry.cancel(handle.runId, Date.now());

    await expect(handle.completion).resolves.toMatchObject({ ok: false });
    expect(registry.get(handle.runId)).toMatchObject({
      status: 'cancelled',
      agentsDispatched: 2,
      agentsCompleted: 2,
    });
    expect(started).toEqual(['first']);
  });

  it('settles a cancelled paused run as cancelled even if its awaited dispatch succeeded', async () => {
    // The success arm resolves held successful dispatches on abort, so a
    // cancelled run's script can still finish normally. The settlement
    // must report the cancellation, not a success that contradicts the
    // registry entry, telemetry, and snapshot.
    //
    // 日本語
    // 中断時も、成功側の分岐は保留中の成功結果を返します。
    // そのため、キャンセルしたワークフローでもスクリプト自体は正常終了する場合があります。
    // 完了処理ではキャンセルを報告し、レジストリの項目、テレメトリ、
    // スナップショットと矛盾する成功を返してはいけません。
    const { config, registry } = configWithRegistry();
    const observed = observeSettlement(registry);
    const { held, handle } = await startHeld(config, { runInBackground: true });
    registry.pause(handle.runId);
    held.resolve?.('done');
    await vi.waitFor(() =>
      expect(registry.get(handle.runId)?.status).toBe('paused'),
    );

    registry.cancel(handle.runId, Date.now());

    await expect(handle.completion).resolves.toMatchObject({
      ok: false,
      message: 'Workflow run cancelled.',
    });
    expect(registry.get(handle.runId)?.status).toBe('cancelled');
    // cancel() fires the terminal statusChange; setRecentLogs then
    // mirrors the final logs onto the already-cancelled entry and
    // re-emits it — both fires are 'cancelled', never a success state.
    //
    // 日本語
    // cancel() は終了状態の statusChange を通知します。続いて setRecentLogs が
    // キャンセル済みの項目に最後のログを反映し、
    // もう一度通知します。どちらも 'cancelled' の状態です。
    expect(observed.terminalStatuses).toEqual(['cancelled', 'cancelled']);
  });

  it('settles a cancelled running run as cancelled when its script absorbs the abort', async () => {
    // The cancelled-settlement guard must cover cancel-from-running too,
    // not only cancel-from-paused: a never-paused run whose script
    // absorbs the abort and still returns normally must not settle ok
    // while the registry entry, telemetry, and snapshot say cancelled.
    //
    // 日本語
    // キャンセル時の完了処理は、一時停止中と実行中の両方を扱う必要があります。
    // 一度も一時停止しなかった場合も、スクリプトが中断を吸収して
    // 正常に戻ることがあります。その場合でも、レジストリの項目、テレメトリ、
    // スナップショットが示すキャンセルと一致するよう、成功を返しません。
    const { config, registry } = configWithRegistry();
    const { held, handle } = await startHeld(config, {
      script:
        'try { return await agent("work"); } catch { return "fallback"; }',
      runInBackground: true,
    });
    expect(registry.get(handle.runId)?.status).toBe('running');

    registry.cancel(handle.runId, Date.now());
    held.reject?.(new Error('aborted'));

    await expect(handle.completion).resolves.toMatchObject({
      ok: false,
      message: 'Workflow run cancelled.',
    });
    expect(registry.get(handle.runId)?.status).toBe('cancelled');
  });

  it('settles an externally failed run as failed even if its script still completes', async () => {
    // The settlement guard must cover every terminal status, not only
    // 'cancelled': resolvePendingApproval's contingency fails the entry
    // and aborts the handle, and the success arm still delivers held
    // successful dispatches on abort — so the script can finish
    // normally while the registry entry, snapshot, and telemetry say
    // 'failed'. The handle must not report ok: true.
    //
    // 日本語
    // 完了時の判定は全ての終了状態を扱う必要があります。
    // resolvePendingApproval の異常時の処理は項目を失敗にし、
    // ハンドルを中断します。成功側の分岐は中断時も保留中の結果を届けるため、
    // スクリプト自体はそのまま正常に
    // 終わる場合があります。レジストリの項目、スナップショット、テレメトリは
    // 'failed' なので、ハンドルも ok: true を報告してはいけません。
    const { config, registry } = configWithRegistry();
    const { held, handle } = await startHeld(config, { runInBackground: true });
    registry.fail(
      handle.runId,
      'Failed to resolve workflow approval: wfap_1',
      Date.now(),
    );
    handle.abort();
    held.resolve?.('done');

    await expect(handle.completion).resolves.toMatchObject({
      ok: false,
      message: 'Failed to resolve workflow approval: wfap_1',
    });
    expect(registry.get(handle.runId)?.status).toBe('failed');
  });

  describe('resuming across a restart', () => {
    // A resume replays a journal. With none on disk it used to dispatch every
    // agent again under the old id while reading as a continuation.
    //
    // 日本語
    // 再開時はジャーナルを再生します。ディスクに存在しない場合、以前は続行と表示しながら
    // 以前の ID で全てのエージェントを実行し直していました。
    it('refuses a resume whose journal is not on disk, before anything is spent or written', async () => {
      const { config, registry, root } = await storedConfig();
      const dispatch = vi.fn(async () => 'live');

      const start = resumeRun(config, 'wf_1234abcd', { dispatch });
      await expect(start).rejects.toThrow(
        'No journal found for workflow run wf_1234abcd, so there is nothing to resume. To run the workflow from the start, call Workflow again without resumeFromRunId.',
      );
      // Typed, so a host resuming on a caller's behalf can answer it as the
      // run's state rather than as its own fault.
      //
      // 日本語
      // 専用の型を使うと、呼び出し元に代わって再開するホストは、
      // これをホスト自身の異常ではなく、ワークフローの状態として返せます。
      await expect(start).rejects.toBeInstanceOf(
        WorkflowJournalUnavailableError,
      );
      await expect(start).rejects.toMatchObject({
        runId: 'wf_1234abcd',
        reason: 'missing',
      });

      expect(dispatch).not.toHaveBeenCalled();
      expect(registry.get('wf_1234abcd')).toBeUndefined();
      expect(registry.isStarting('wf_1234abcd')).toBe(false);
      expect(writeWorkflowSnapshotMock).not.toHaveBeenCalled();
      expect(persistInlineWorkflowScriptMock).not.toHaveBeenCalled();
      // The refusal must not leave behind the journal it found missing.
      //
      // 日本語
      // ジャーナルが存在しないために再開を拒否した場合、新しくジャーナルを作って残してはいけません。
      await expect(fs.readdir(root)).resolves.toEqual([]);
    });

    it('refuses a resume whose script has a dynamic import, leaving its files as they were', async () => {
      const { config, registry, root } = await storedConfig();
      const runId = 'wf_1234abcd';
      const files: Record<string, string> = {
        [path.join(runId, 'journal.jsonl')]: '{"kind":"prior"}\n',
        [`${runId}.json`]: '{"status":"completed"}',
        [path.join('generated', 'inline', `${runId}.js`)]:
          'return await agent("work")',
      };
      for (const [name, content] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(root, name)), {
          recursive: true,
        });
        await fs.writeFile(path.join(root, name), content);
      }
      const dispatch = vi.fn(async () => 'live');

      const start = resumeRun(config, runId, {
        script: 'await agent("work");\nawait import("node:fs");',
        dispatch,
      });
      await expect(start).rejects.toBeInstanceOf(
        WorkflowScriptNotLaunchedError,
      );
      await expect(start).rejects.toThrow(/line 2: dynamic import\(\)/);

      expect(dispatch).not.toHaveBeenCalled();
      expect(registry.get(runId)).toBeUndefined();
      expect(registry.isStarting(runId)).toBe(false);
      expect(writeWorkflowSnapshotMock).not.toHaveBeenCalled();
      expect(persistInlineWorkflowScriptMock).not.toHaveBeenCalled();
      for (const [name, content] of Object.entries(files)) {
        await expect(fs.readFile(path.join(root, name), 'utf8')).resolves.toBe(
          content,
        );
      }
      await expect(fs.readdir(root)).resolves.toEqual(
        expect.arrayContaining(['generated', runId, `${runId}.json`]),
      );
      await expect(fs.readdir(root)).resolves.toHaveLength(3);
    });

    it('refuses a resume whose journal cannot be read, and says why', async () => {
      const { config, registry, root } = await storedConfig();
      // A directory where the journal file should be.
      //
      // 日本語
      // ジャーナルファイルがあるべき場所にディレクトリがあります。
      await fs.mkdir(path.join(root, 'wf_1234abcd', 'journal.jsonl'), {
        recursive: true,
      });
      const dispatch = vi.fn(async () => 'live');

      const start = resumeRun(config, 'wf_1234abcd', { dispatch });
      await expect(start).rejects.toThrow(
        /^Could not read the journal for workflow run wf_1234abcd: \S/,
      );
      await expect(start).rejects.toMatchObject({
        name: 'WorkflowJournalUnavailableError',
        runId: 'wf_1234abcd',
        reason: 'unreadable',
      });
      expect(dispatch).not.toHaveBeenCalled();
      expect(registry.get('wf_1234abcd')).toBeUndefined();
    });

    // Journals written before the `launched` record exist as empty files for
    // runs that had cached nothing yet; those run ids must stay resumable.
    //
    // 日本語
    // launched レコードの導入前は、キャッシュした内容がまだない実行のジャーナルは空ファイルでした。
    // このような実行 ID も引き続き再開できる必要があります。
    it('resumes a run whose journal exists and holds nothing', async () => {
      const { config, root } = await storedConfig();
      await fs.mkdir(path.join(root, 'wf_1234abcd'), { recursive: true });
      await fs.writeFile(path.join(root, 'wf_1234abcd', 'journal.jsonl'), '');
      const dispatch = vi.fn(async () => 'live');

      const handle = await resumeRun(config, 'wf_1234abcd', { dispatch });

      await expect(handle.completion).resolves.toMatchObject({
        ok: true,
        outcome: { result: 'live' },
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('opens a fresh journal with a launched record, and never a resumed one', async () => {
      const { config } = await storedConfig();
      const types = () =>
        writeLineMock.mock.calls.map(
          ([, entry]) => (entry as { type: string }).type,
        );

      const first = await runSettled(config, {
        script: 'return await agent("work")',
        dispatch: async () => 'live',
      });
      expect(types()).toEqual(['launched', 'started', 'result']);
      expect(writeLineMock.mock.calls[0][1]).toEqual({
        type: 'launched',
        version: 1,
      });

      writeLineMock.mockClear();
      const resumed = await resumeRun(config, first.runId, {
        dispatch: async () => 'live',
      });
      await resumed.completion;
      expect(types()).not.toContain('launched');
    });

    it('does not mark a launch when the journal could not be created', async () => {
      const { config } = await storedConfig();
      vi.spyOn(WorkflowJournal.prototype, 'ensureExists').mockResolvedValueOnce(
        false,
      );

      const handle = await runSettled(config, {
        script: 'return "done"',
        dispatch: unused,
      });

      expect(handle.journalPath).toBeUndefined();
      expect(writeLineMock).not.toHaveBeenCalled();
    });

    // The registry does not outlive the process. After a restart the snapshot
    // is what still says the run carried a reference; without reading it the
    // resumed run would settle unattributed and overwrite that snapshot.
    //
    // 日本語
    // レジストリはプロセスが終わると失われます。再起動後に参照情報が残るのは
    // スナップショットだけです。それを読まなければ、再開した実行は参照先がない状態で完了し、
    // 既存のスナップショットを上書きします。
    it('refuses a resume whose snapshot carries a source reference its journal lacks', async () => {
      const { config, registry } = await storedConfig();
      vi.spyOn(WorkflowJournal.prototype, 'load').mockResolvedValueOnce(
        EMPTY_LOADED_JOURNAL,
      );
      readWorkflowSnapshotMock.mockResolvedValueOnce({
        runId: 'wf_1234abcd',
        sourceRef: { id: 'definition-7', revision: 'rev-3' },
      });
      const dispatch = vi.fn(async () => 'live');

      await expect(
        resumeRun(config, 'wf_1234abcd', { dispatch }),
      ).rejects.toThrow(
        'Workflow source metadata is missing from its journal.',
      );

      expect(readWorkflowSnapshotMock).toHaveBeenCalledWith(
        config,
        'wf_1234abcd',
      );
      expect(dispatch).not.toHaveBeenCalled();
      expect(registry.get('wf_1234abcd')).toBeUndefined();
      expect(writeWorkflowSnapshotMock).not.toHaveBeenCalled();
    });

    it('resumes when neither the snapshot nor the journal carries a source reference', async () => {
      const { config } = await storedConfig();
      vi.spyOn(WorkflowJournal.prototype, 'load').mockResolvedValueOnce(
        EMPTY_LOADED_JOURNAL,
      );
      readWorkflowSnapshotMock.mockResolvedValueOnce({ runId: 'wf_1234abcd' });

      const handle = await resumeRun(config, 'wf_1234abcd', {
        dispatch: async () => 'live',
      });

      await expect(handle.completion).resolves.toMatchObject({ ok: true });
    });

    it('asks the live registry entry, not the snapshot, while the process still has one', async () => {
      const { config } = await storedConfig();
      const first = await runSettled(config, {
        script: 'return await agent("work")',
        dispatch: async () => 'live',
      });
      // A stale snapshot must not overrule the entry the process still holds.
      //
      // 日本語
      // 古いスナップショットで、プロセスが現在保持しているレジストリの項目を上書きしてはいけません。
      readWorkflowSnapshotMock.mockResolvedValue({
        runId: first.runId,
        sourceRef: { id: 'definition-7', revision: 'rev-3' },
      });

      const resumed = await resumeRun(config, first.runId, {
        dispatch: async () => 'live',
      });

      await expect(resumed.completion).resolves.toMatchObject({ ok: true });
      expect(readWorkflowSnapshotMock).not.toHaveBeenCalled();
    });
  });

  describe('the run checkpoint', () => {
    it('is on disk while the run is live, and gone once it settles', async () => {
      const { config, root } = await storedConfig();
      const held = heldDispatch();
      const handle = await startRun(config, {
        script:
          'export const meta = { name: "audit", description: "Audit" };\nreturn await agent("work")',
        args: { files: ['a.csv'] },
        dispatch: held.dispatch,
      });
      const file = path.join(root, handle.runId, 'checkpoint.json');

      await vi.waitFor(async () =>
        expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({
          runId: handle.runId,
          pid: process.pid,
          meta: { name: 'audit', description: 'Audit' },
          description: 'audit',
          args: { files: ['a.csv'] },
        }),
      );
      // This process still has the run, whatever the pid check would say.
      //
      // 日本語
      // PID の検査結果にかかわらず、現在のプロセスには、まだこの実行の情報があります。
      await expect(
        claimInterruptedWorkflowRuns(config, { isProcessRunning: () => false }),
      ).resolves.toEqual([]);

      await vi.waitFor(() => expect(held.resolve).toBeDefined());
      held.resolve!('done');
      await expect(handle.completion).resolves.toMatchObject({ ok: true });
      await expect(fs.access(file)).rejects.toThrow();
    });

    // The write is not awaited at start; settlement must wait for it, or a run
    // that ends before the write lands removes nothing and leaves the file.
    //
    // 日本語
    // 開始時には書き込みを待たないため、完了処理が書き込みを待つ必要があります。
    // 書き込みに先立って実行が終わると、その時点では何も削除できず、後からファイルが残ります。
    it('does not outlive a run that settles before its write lands', async () => {
      const { config, root } = await storedConfig();
      await wrapNextCheckpointWrite(async (write) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return write();
      });

      const handle = await runSettled(config, {
        script: 'return "done"',
        dispatch: unused,
      });

      expect(writeWorkflowCheckpointMock).toHaveBeenCalledTimes(1);
      await expect(
        fs.access(path.join(root, handle.runId, 'checkpoint.json')),
      ).rejects.toThrow();
    });

    // A history retry reads a surviving checkpoint as a process that has not
    // been seen to exit, and refuses. So a resume that registers before its
    // own checkpoint lands leaves another process free to start a second
    // runner on the same journal -- the one thing the refusal exists to stop.
    //
    // 日本語
    // 履歴からの再試行では、残っているチェックポイントを、まだ終了を確認できていないプロセスのものとして
    // 扱い、再開を拒否します。再開時のチェックポイントが書き上がる前に登録すると、
    // 別のプロセスが同じジャーナルで二つ目のランナーを起動できてしまいます。
    // 同じジャーナルでの重複実行を防ぐために、この拒否処理があります。
    describe('a resume waits for its own', () => {
      const settledRun = async (config: Config) => {
        const first = await runSettled(config, {
          script: 'return await agent("work")',
          dispatch: async () => 'live',
        });
        writeWorkflowCheckpointMock.mockClear();
        return first;
      };

      it('does not register until the checkpoint is on disk', async () => {
        const { config, registry } = await storedConfig();
        const first = await settledRun(config);
        let release: (() => void) | undefined;
        await wrapNextCheckpointWrite(async (write) => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return write();
        });

        const resume = resumeRun(config, first.runId, {
          dispatch: async () => 'live',
        });
        await vi.waitFor(() => expect(release).toBeDefined());

        // Still the settled run, not this one: nothing has replaced it.
        //
        // 日本語
        // まだ以前に完了した実行を指します。今回の実行では置き換わっていません。
        expect(registry.get(first.runId)?.status).toBe('completed');
        expect(registry.get(first.runId)?.startMode).toBeUndefined();

        release!();
        await expect((await resume).completion).resolves.toMatchObject({
          ok: true,
        });
        expect(registry.get(first.runId)?.startMode).toBe('retry');
      });

      it('refuses the start when the checkpoint cannot be written', async () => {
        const { config, registry } = await storedConfig();
        const first = await settledRun(config);
        const settled = registry.get(first.runId);
        const journal = await fs.readFile(first.journalPath!, 'utf8');
        const dispatch = vi.fn(async () => 'live');
        writeWorkflowCheckpointMock.mockResolvedValueOnce('failed');

        await expect(
          resumeRun(config, first.runId, { dispatch }),
        ).rejects.toThrow(
          `Could not record that workflow run ${first.runId} is running again, so another process could start it a second time. Nothing was started; try again.`,
        );

        expect(dispatch).not.toHaveBeenCalled();
        // The very entry the settled run left, not a replacement: the run is
        // exactly as resumable as it was before this start was attempted.
        //
        // 日本語
        // 以前の実行の完了時に残した項目そのものです。置き換えていないため、
        // 今回の開始を試す前と変わらず再開できます。
        expect(registry.get(first.runId)).toBe(settled);
        expect(registry.get(first.runId)?.status).toBe('completed');
        await expect(fs.readFile(first.journalPath!, 'utf8')).resolves.toBe(
          journal,
        );
        await expect(fs.readFile(first.scriptPath!, 'utf8')).resolves.toBe(
          'return await agent("work")',
        );
      });

      it('starts when there is nowhere to keep a checkpoint', async () => {
        const { config } = await storedConfig();
        const first = await settledRun(config);
        writeWorkflowCheckpointMock.mockResolvedValueOnce('unavailable');

        const handle = await resumeRun(config, first.runId, {
          dispatch: async () => 'live',
        });

        await expect(handle.completion).resolves.toMatchObject({ ok: true });
      });

      // The write is the only await between the last cancellation check and
      // `register`, and `register` does not read the controller. Without a
      // second check the run registers anyway and settles `failed`, under a
      // caller that was handed `{cancelled: true}`.
      //
      // 日本語
      // 書き込みは、最後のキャンセル検査と register の間にある唯一の await です。
      // register 自体はコントローラーを参照しません。
      // 二回目の検査がなければ、実行を登録して 'failed' で完了する一方、
      // 呼び出し元には {cancelled: true} を返してしまいます。
      it('reports a cancellation that lands while the checkpoint is being written', async () => {
        const { config, registry, root } = await storedConfig();
        const first = await settledRun(config);
        const settled = registry.get(first.runId);
        let wrote = false;
        await wrapNextCheckpointWrite(async (write) => {
          const outcome = await write();
          // The file is on disk; the cancel arrives before `register`.
          //
          // 日本語
          // ファイルがディスクに書き出された後、register の前にキャンセルが届きます。
          expect(registry.cancelStarting(first.runId)).toBe(true);
          wrote = true;
          return outcome;
        });
        const dispatch = vi.fn(async () => 'live');

        await expect(
          resumeRun(config, first.runId, { runInBackground: true, dispatch }),
        ).rejects.toBeInstanceOf(WorkflowStartCancelledError);

        expect(wrote).toBe(true);
        expect(dispatch).not.toHaveBeenCalled();
        // Not replaced by a run that never started, and no record left
        // claiming a process still has it.
        //
        // 日本語
        // 一度も開始しなかった実行で既存の項目を置き換えず、
        // プロセスが稼働中であることを示すレコードも残しません。
        expect(registry.get(first.runId)).toBe(settled);
        expect(registry.get(first.runId)?.status).toBe('completed');
        await expect(
          fs.access(path.join(root, first.runId, 'checkpoint.json')),
        ).rejects.toThrow();
      });

      it('takes back the checkpoint when the start it recorded then fails', async () => {
        const { config, registry, root } = await storedConfig();
        const first = await settledRun(config);
        const file = path.join(root, first.runId, 'checkpoint.json');
        vi.spyOn(registry, 'register').mockImplementationOnce(() => {
          throw new Error('registry said no');
        });

        await expect(
          resumeRun(config, first.runId, { dispatch: async () => 'live' }),
        ).rejects.toThrow('registry said no');

        // Left behind, it would read as a live run in another process and
        // refuse every later retry until that pid is gone.
        //
        // 日本語
        // 残すと、別プロセスで実行中であるかのように読み取られ、
        // その PID がなくなるまで以降の再試行を全て拒否します。
        await expect(fs.access(file)).rejects.toThrow();
      });

      it('does not hold a fresh start for a write nothing depends on', async () => {
        const { config } = await storedConfig();
        let release: (() => void) | undefined;
        let landed = false;
        await wrapNextCheckpointWrite(async (write) => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          landed = true;
          return write();
        });

        const handle = await startRun(config, {
          script: 'return "done"',
          dispatch: unused,
        });

        // A fresh run has no history entry for anyone to retry, so its
        // checkpoint only matters if this process dies first.
        //
        // 日本語
        // 新しい実行には再試行に使える履歴項目がありません。
        // このチェックポイントが必要になるのは、現在のプロセスが先に終了した場合だけです。
        expect(landed).toBe(false);
        release!();
        await expect(handle.completion).resolves.toMatchObject({ ok: true });
      });

      it('starts a fresh run whose checkpoint could not be written', async () => {
        const { config } = await storedConfig();
        writeWorkflowCheckpointMock.mockResolvedValueOnce('failed');

        await runOk(config, {
          script: 'return "done"',
          dispatch: unused,
        });
      });
    });
  });

  it('rejects a concurrent resume while the original run is active', async () => {
    const { config, registry } = configWithRegistry();
    const runId = 'wf_1234abcd';
    const { held, handle: original } = await startHeld(config, {
      script: 'return await agent("original")',
      resumeFromRunId: runId,
      runInBackground: true,
    });
    const replacementCaller = new AbortController();
    const replacementDispatch = vi.fn(async () => 'replacement');

    try {
      await expect(
        startRun(config, {
          signal: replacementCaller.signal,
          script: 'return await agent("replacement")',
          resumeFromRunId: runId,
          dispatch: replacementDispatch,
        }),
      ).rejects.toThrow(/is still running/);
      expect(registry.getHandle(runId)).toBe(original);
      expect(replacementDispatch).not.toHaveBeenCalled();
      expect(getEventListeners(replacementCaller.signal, 'abort')).toHaveLength(
        0,
      );
    } finally {
      held.resolve?.('original');
      await original.completion;
    }

    expect(registry.get(runId)?.result).toBe('original');
  });

  it('ignores late dispatch callbacks from a prior retry entry', async () => {
    const { config, registry } = configWithRegistry();
    const runId = 'wf_1234abcd';
    const originalDispatch = heldDispatch();
    const original = await startRun(config, {
      script: 'agent("original"); throw new Error("original failed")',
      resumeFromRunId: runId,
      runInBackground: true,
      dispatch: originalDispatch.dispatch,
    });
    await expect(original.completion).resolves.toMatchObject({ ok: false });

    const retryDispatch = heldDispatch();
    const retry = await startRun(config, {
      script: 'return await agent("retry")',
      resumeFromRunId: runId,
      runInBackground: true,
      dispatch: retryDispatch.dispatch,
    });
    await vi.waitFor(() => expect(retryDispatch.resolve).toBeDefined());

    originalDispatch.reject?.(new Error('aborted by old controller'));
    retryDispatch.resolve?.('done');
    await expect(retry.completion).resolves.toMatchObject({ ok: true });

    expect(registry.get(runId)?.dispatches).toEqual([
      expect.objectContaining({ status: 'completed' }),
    ]);
    expect(registry.get(runId)?.events).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'dispatch-failed',
          error: 'aborted by old controller',
        }),
      ]),
    );
  });

  it('settles a background agent failure to null after caller abort', async () => {
    const { config, registry } = configWithRegistry();
    const caller = new AbortController();
    const { held, handle } = await startHeld(config, {
      signal: caller.signal,
      runInBackground: true,
    });

    caller.abort();
    held.reject?.(new Error('background boom'));

    await expect(handle.completion).resolves.toMatchObject({
      ok: true,
      outcome: { result: null },
    });
    expect(registry.get(handle.runId)?.status).toBe('completed');
  });

  it('routes registry cancellation through each live handle', async () => {
    const cancelCases: Array<{
      cancel: (registry: WorkflowRunRegistry, runId: string) => void;
    }> = [
      {
        cancel: (registry, runId) => registry.cancel(runId, Date.now()),
      },
      {
        cancel: (registry) => registry.abortAll(),
      },
    ];

    for (const { cancel } of cancelCases) {
      const { config, registry } = configWithRegistry();
      const observed = observeSettlement(registry);
      const held = heldDispatch();
      const handle = await startRun(config, {
        script: 'return await agent("work")',
        runInBackground: true,
        dispatch: held.dispatch,
      });
      const abortSpy = vi.spyOn(handle, 'abort');
      await vi.waitFor(() => expect(held.reject).toBeDefined());

      cancel(registry, handle.runId);

      expect(abortSpy).toHaveBeenCalledOnce();
      expect(observed.abortCount()).toBe(1);
      expect(registry.get(handle.runId)?.status).toBe('cancelled');
      expect(registry.getHandle(handle.runId)).toBe(handle);

      held.reject?.(new Error('aborted'));
      const result = await handle.completion;
      expect(result.ok).toBe(false);
      expect(registry.get(handle.runId)?.status).toBe('cancelled');
      expect(registry.getHandle(handle.runId)).toBeUndefined();
    }

    expect(writeWorkflowSnapshotMock).toHaveBeenCalledTimes(2);
    expect(logWorkflowRunMock).toHaveBeenCalledTimes(2);
  });

  it('does not journal a failed agent when the run handle aborts it', async () => {
    const { config } = await storedConfig();
    const { held, handle } = await startHeld(config, {
      script: `return await agent('work');`,
    });

    handle.abort();
    held.reject?.(new Error('cancelled by run handle'));
    await handle.completion;

    const journalEntries = writeLineMock.mock.calls.map(
      (call) => call[1] as { type: string },
    );
    expect(journalEntries.some((entry) => entry.type === 'started')).toBe(true);
    expect(journalEntries.some((entry) => entry.type === 'failed')).toBe(false);
  });

  it('classifies the internal wall-clock timeout as failed', async () => {
    vi.useFakeTimers();
    vi.stubEnv('QWEN_CODE_MAX_WORKFLOW_SECONDS', '1');
    const timedOut = configWithRegistry();
    const observed = observeSettlement(timedOut.registry);
    const handle = await startRun(timedOut.config, {
      script: 'await new Promise(() => {})',
      runInBackground: true,
      dispatch: unused,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    const result = await handle.completion;
    expect(result.ok).toBe(false);
    expect(timedOut.registry.get(handle.runId)?.status).toBe('failed');
    expect(observed.terminalStatuses).toEqual(['failed']);
    expect(observed.abortCount()).toBe(1);
    expect(writeWorkflowSnapshotMock).toHaveBeenCalledOnce();
    expect(logWorkflowRunMock).toHaveBeenCalledOnce();
  });

  // ── Pre-launch compile gate ──────────────────────────────────────────
  // `start()` used to mint a runId, open a journal and register the run
  // before a byte was parsed, so one TypeScript annotation produced a
  // registered, failed run: a phantom row in `/workflows`, a snapshot on
  // disk, and a telemetry event, for a workflow that never began.
  //
  // 日本語
  // 起動前のコンパイル判定
  // 以前の start() は、コードを一文字も解析する前に runId を発行し、
  // ジャーナルを開いて実行を登録していました。そのため、TypeScript の型注釈一つで
  // 実行が失敗扱いで登録され、開始していないのに /workflows の行、
  // ディスク上のスナップショット、テレメトリイベントが残りました。
  describe('pre-launch compile gate', () => {
    const TS_ANNOTATION = "const target: string = 'x';\nawait agent(target);";

    it('refuses a script that cannot compile', async () => {
      const { config } = configWithRegistry();
      await expect(startRun(config, { script: TS_ANNOTATION })).rejects.toThrow(
        /was not launched/,
      );
    });

    // The point of the gate is not the message, it is that nothing survives
    // the refusal. Each of these is a side effect the old ordering produced
    // for a script that never ran.
    //
    // 日本語
    // 判定で重要なのは、拒否した場合に何も残さないことです。
    // これらはすべて、以前の処理順序では
    // 一度も実行しなかったスクリプトに対して発生した副作用です。
    it('leaves no run, no snapshot, no journal and no telemetry behind', async () => {
      const { config, registry } = configWithRegistry();
      logWorkflowRunMock.mockClear();
      writeWorkflowSnapshotMock.mockClear();
      writeLineMock.mockClear();

      await expect(
        startRun(config, { script: TS_ANNOTATION }),
      ).rejects.toThrow();

      expect(registry.list()).toHaveLength(0);
      expect(writeWorkflowSnapshotMock).not.toHaveBeenCalled();
      expect(logWorkflowRunMock).not.toHaveBeenCalled();
      expect(writeLineMock).not.toHaveBeenCalled();
    });

    it('names the offending line and explains the usual cause', async () => {
      const { config } = configWithRegistry();
      const error = await startRun(config, {
        script: `await agent('one');\n${TS_ANNOTATION}`,
      }).then(
        () => {
          throw new Error('expected the script to be refused');
        },
        (e: unknown) => e as Error,
      );

      // Line 2 of the script, not line 3 of the wrapped source the vm sees.
      //
      // 日本語
      // VM に渡すラップ後のソースの 3 行目ではなく、スクリプトの 2 行目です。
      expect(error.message).toContain('line 2');
      expect(error.message).toContain('^');
      expect(error.message).toContain('plain JavaScript');
      expect(error.message).toContain('TypeScript syntax');
    });

    it.each([
      ['CRLF', '\r\n'],
      ['U+2028', '\u2028'],
      ['lone CR', '\r'],
    ])(
      'attributes the author line with %s separators',
      async (_name, separator) => {
        const { config } = configWithRegistry();
        const error = await startRun(config, {
          script: `await agent('one');${separator}const x: string = 1;`,
        }).catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(WorkflowScriptNotLaunchedError);
        expect((error as Error).message).toContain('line 2');
        expect((error as Error).message).toContain('const x: string = 1;');
      },
    );

    // A dynamic import() fails only when V8 reaches it, after the agents
    // before it have been spent. Refused here with its own cause instead.
    //
    // 日本語
    // 動的 import() は V8 がその箇所に到達した時点で失敗し、
    // 先行するエージェントの予算はすでに消費されています。事前に固有の理由を付けて拒否します。
    it('refuses a dynamic import before any agent runs, without the syntax hint', async () => {
      const { config, registry, root } = await storedConfig();
      const dispatch = vi.fn(async () => 'ok');

      const start = startRun(config, {
        script: "await agent('must-not-run');\nimport('node:fs');\nreturn 1;",
        dispatch,
      });
      await expect(start).rejects.toBeInstanceOf(
        WorkflowScriptNotLaunchedError,
      );
      await expect(start).rejects.toThrow(
        /line 2: dynamic import\(\) is not supported in workflow scripts/,
      );
      await expect(start).rejects.toThrow(/inside an agent\(\) call/);
      await expect(start).rejects.not.toThrow(/TypeScript syntax/);

      expect(dispatch).not.toHaveBeenCalled();
      expect(registry.list()).toHaveLength(0);
      expect(writeWorkflowSnapshotMock).not.toHaveBeenCalled();
      expect(logWorkflowRunMock).not.toHaveBeenCalled();
      expect(writeLineMock).not.toHaveBeenCalled();
      await expect(fs.readdir(root)).resolves.toEqual([]);
    });

    // A malformed `export const meta` cannot start a run either, and it
    // reaches the same refusal rather than becoming a registered failure.
    //
    // 日本語
    // 正しくない export const meta でもワークフローを開始できません。
    // 登録後の失敗にせず、同じ起動前の判定で拒否します。
    it.each([
      [
        'export const meta = { name: someIdentifier }\nawait x();',
        'extractAndStripMeta',
      ],
      ["export const meta = { name: 'x'", 'stripExportMeta'],
    ])(
      'refuses a malformed meta literal without leaking internal names',
      async (script, internalName) => {
        const { config, registry } = configWithRegistry();
        const error = await startRun(config, { script }).catch(
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(WorkflowScriptNotLaunchedError);
        expect((error as Error).message).toMatch(
          /invalid meta object literal|unbalanced braces/,
        );
        expect((error as Error).message).not.toContain(internalName);
        expect((error as Error).message).not.toContain('has a syntax error');
        expect(registry.list()).toHaveLength(0);
      },
    );

    // The equivalence that makes the gate trustworthy: the gate and the run
    // compile through one exported function, so a script cannot pass the gate
    // and then fail to compile inside the run. Drive both sides from one
    // fixture list — if they ever diverge, one of these rows flips.
    //
    // 日本語
    // 事前判定と実行は、どちらも同じエクスポート済み関数でコンパイルします。
    // そのため、スクリプトが事前判定を通過してから
    // 実行中にコンパイルだけで失敗することはありません。両方を同じフィクスチャー一覧で検証します。
    // 動作が分かれれば、いずれかの行で期待結果と一致しなくなります。
    it('accepts exactly what the shared compile step accepts', async () => {
      const fixtures = [
        "await agent('plain');",
        "export const meta = { name: 'n', description: 'd' }\nawait agent('x');",
        '',
        "const s = 'a: string = 1';\nawait agent(s);", // looks like TS, is a string（TypeScript のコードのように見えますが、文字列です。）
        TS_ANNOTATION,
        'await agent(',
        'export const meta = { name: someIdentifier }',
        "await agent('a');\nawait import('node:fs');",
        'const s = "import(\'node:fs\')";\nawait agent(s);',
      ];

      for (const source of fixtures) {
        let compileThrew = false;
        try {
          compileWorkflowScript(source);
        } catch {
          compileThrew = true;
        }

        const { config } = configWithRegistry();
        const started = await startRun(config, {
          script: source,
          dispatch: async () => 'ok',
        }).then(
          (handle) => {
            void handle.completion.catch(() => undefined);
            return true;
          },
          () => false,
        );

        expect(
          started,
          `fixture disagreed between gate and compile: ${JSON.stringify(source)}`,
        ).toBe(!compileThrew);
      }
    });
  });
  // ── Persisted inline script ─────────────────────────────────────────
  // An inline script used to exist only in memory and in the terminal
  // snapshot: a model that wanted to resume had to re-send the whole source,
  // and a user had no file to read. The runner now writes it under the
  // generated root — the same root `{scriptPath}` already trusts — so the
  // path it hands back is one the loader will take back.
  //
  // 日本語
  // インラインスクリプトの永続化
  // 以前、インラインスクリプトはメモリと終了時のスナップショットにしか残りませんでした。
  // 再開したいモデルはソース全体を再送する必要があり、
  // ユーザーが読めるファイルもありませんでした。ランナーは現在、生成用のルートに書き込みます。
  // このルートは {scriptPath} の読み込みでも許可する場所のため、
  // 返したパスをローダーに渡し直して読み込めます。
  describe('persisted inline script', () => {
    it('writes the inline script under the generated root and hands back both paths', async () => {
      const { config, registry, root } = await storedConfig();
      const script = 'return "done"';

      const handle = await runOk(config, { script, dispatch: unused });

      const expected = path.join(inlineDir(root), `${handle.runId}.js`);
      expect(handle.scriptPath).toBe(expected);
      expect(handle.journalPath).toBe(
        path.join(root, handle.runId, 'journal.jsonl'),
      );
      await expect(fs.readFile(expected, 'utf8')).resolves.toBe(script);
      if (process.platform !== 'win32') {
        const stat = await fs.stat(expected);
        expect(stat.mode & 0o777).toBe(0o600);
      }
      // The registry entry carries both too: the terminal notification is
      // built from the entry, long after the handle is out of scope.
      //
      // 日本語
      // レジストリの項目にも両方の値を持たせます。
      // ハンドルのスコープを抜けた後、終了通知をこの項目から組み立てるためです。
      const entry = registry.get(handle.runId);
      expect(entry?.scriptPath).toBe(expected);
      expect(entry?.journalPath).toBe(handle.journalPath);
    });

    it('writes nothing for a scriptPath launch and reports the loaded path', async () => {
      const { config, root } = await storedConfig();
      resolveSavedWorkflowScriptMock.mockResolvedValueOnce(
        savedWorkflow('review', '/tmp/review.js', 'return "loaded"'),
      );

      const handle = await runOk(config, {
        scriptPath: '/tmp/review.js',
        dispatch: unused,
      });

      expect(handle.scriptPath).toBe('/tmp/review.js');
      await expect(fs.readdir(inlineDir(root))).rejects.toThrow();
    });

    it('does not replace an existing script path with a generated copy', async () => {
      const { config, root } = await storedConfig();

      const handle = await runOk(config, {
        script: 'return "loaded"',
        scriptPath: '/tmp/review.js',
        dispatch: unused,
      });

      expect(handle.scriptPath).toBe('/tmp/review.js');
      await expect(fs.readdir(inlineDir(root))).rejects.toThrow();
    });

    it('leaves no file behind when the script does not compile', async () => {
      const { config, root } = await storedConfig();

      await expect(
        startRun(config, {
          script: "const target: string = 'x';\nawait agent(target);",
        }),
      ).rejects.toThrow(/was not launched/);

      await expect(fs.readdir(inlineDir(root))).rejects.toThrow();
    });

    // A symlinked generated root is refused by the loader, so writing through
    // it would persist a script nothing can read back — and it is the shape a
    // planted link would use to place model-authored source outside the
    // runtime dir. Degrade, never fail the run over it.
    //
    // 日本語
    // シンボリックリンクを使った生成用ルートは、ローダーが拒否します。
    // そこに書き込んでも、スクリプトを再び読み込めなくなります。
    // 保存を見送り、ワークフロー自体はこの理由で失敗させません。
    it('refuses a symlinked generated root without failing the run', async () => {
      const { config, root } = await storedConfig();
      const outside = path.join(root, 'outside');
      await fs.mkdir(outside, { recursive: true });
      await fs.symlink(outside, path.join(root, 'generated'), 'dir');

      const handle = await runOk(config, {
        script: 'return "done"',
        dispatch: unused,
      });

      expect(handle.scriptPath).toBeUndefined();
      await expect(fs.readdir(outside)).resolves.toEqual([]);
    });

    // The resume contract the description states: edit that file, pass the
    // path back. The second run must land on the same file rather than
    // accumulating a copy per attempt.
    //
    // 日本語
    // 説明に記載した再開手順を検証します。返されたファイルを編集し、そのパスを渡し直します。
    // 二回目の実行も同じファイルを使い、
    // 試行のたびにコピーを増やしません。
    it('overwrites the same file when an inline run is resumed', async () => {
      const { config, root } = await storedConfig();

      const first = await runOk(config, {
        script: 'return "first"',
        dispatch: unused,
      });

      const second = await runOk(config, {
        script: 'return "second"',
        resumeFromRunId: first.runId,
        dispatch: unused,
      });

      expect(second.scriptPath).toBe(first.scriptPath);
      await expect(fs.readFile(first.scriptPath!, 'utf8')).resolves.toBe(
        'return "second"',
      );
      await expect(fs.readdir(inlineDir(root))).resolves.toEqual([
        `${first.runId}.js`,
      ]);
    });
  });
  // A `+250k` turn target belongs to the turn, not to this run: the run's
  // budget measures the turn, while the registry — what `/workflows` and the
  // snapshot show — keeps this run's own figures and records no cap for it.
  //
  // 日本語
  // +250k の目標は個々のワークフロー実行ではなく、ターン全体に対するものです。
  // 予算はターン全体を測りますが、/workflows とスナップショットが参照するレジストリには
  // この実行自身の使用量だけを記録し、実行単位の上限は記録しません。
  it('builds a directive budget from the turn and registers no per-run cap', async () => {
    const { config, registry } = configWithRegistry();
    const turns = new TurnBudget();
    turns.beginTurn({
      promptId: 'turn',
      sessionId: 'runner-turn',
      budget: 250_000,
      directiveText: '+250k',
      outputTokensAtTurnStart: 0,
    });
    Object.assign(config, {
      getSessionId: () => 'runner-turn',
      getTurnBudget: () => turns,
    });

    const handle = await startRun(config, {
      script: 'return budget.total',
      dispatch: unused,
    });

    expect(registry.get(handle.runId)?.parentSessionId).toBe('runner-turn');

    await expect(handle.completion).resolves.toMatchObject({
      ok: true,
      outcome: { result: 250_000 },
    });
    expect(handle.budget.source).toBe('directive');
    expect(handle.budget.total).toBe(250_000);
    expect(registry.get(handle.runId)?.tokenBudgetTotal).toBeNull();
  });
});

// ── Workflow size ─────────────────────────────────────────────────────
// The runner is the one place a run's size is evaluated: it reads the
// guideline once, checks on every scheduled agent and every spend update, and
// hands the first warning to the registry. The thresholds themselves are
// covered in workflow-size.test.ts; these pin the wiring.
//
// 日本語
// ワークフローの規模
// 実行の規模を評価するのはランナーだけです。目安を一度読み込み、
// エージェントを予定に入れるたび、また使用量を更新するたびに検査して、
// 最初の警告をレジストリへ渡します。
// 閾値自体は workflow-size.test.ts で検証します。ここでは処理間の受け渡しを検証します。
describe('WorkflowRunner — workflow size', () => {
  beforeEach(() => {
    logWorkflowSizeWarningMock.mockClear();
  });

  function fanOut(count: number): string {
    return `return await parallel(Array.from({ length: ${count} }, (_, i) => () => agent('item ' + i)))`;
  }

  it('flags a run that schedules more agents than the default guideline, once', async () => {
    const { config, registry } = configWithRegistry();
    const handle = await runOk(config, {
      script: fanOut(WORKFLOW_SIZE_GUIDELINE_AGENTS.medium + 5),
      dispatch: async () => 'ok',
    });

    expect(registry.get(handle.runId)?.sizeWarning).toMatchObject({
      axis: 'agents',
      scheduledAgents: WORKFLOW_SIZE_GUIDELINE_AGENTS.medium + 1,
      agentCap: WORKFLOW_SIZE_GUIDELINE_AGENTS.medium,
      capFromGuideline: true,
    });
    expect(logWorkflowSizeWarningMock).toHaveBeenCalledTimes(1);
  });

  it('takes the agent threshold from a configured guideline', async () => {
    const { config, registry } = configWithRegistry();
    Object.assign(config, {
      getWorkflowSizeGuideline: () => ({ size: 'small', isDefault: false }),
    });
    const handle = await runSettled(config, {
      script: fanOut(WORKFLOW_SIZE_GUIDELINE_AGENTS.small + 1),
      dispatch: async () => 'ok',
    });

    expect(registry.get(handle.runId)?.sizeWarning).toMatchObject({
      axis: 'agents',
      agentCap: WORKFLOW_SIZE_GUIDELINE_AGENTS.small,
    });
  });

  it('stays quiet within bounds, and lets the env raise the threshold', async () => {
    vi.stubEnv(WORKFLOW_SIZE_WARNING_AGENTS_ENV, '100');
    try {
      const { config, registry } = configWithRegistry();
      const handle = await runSettled(config, {
        // Past the default guideline, under the env threshold, and under the
        // token projection (20 × 70k < 1.5M).
        //
        // 日本語
        // 既定の目安を超えていますが、環境変数による閾値と
        // トークンの推定上限（20 × 70k < 1.5M）は下回ります。
        script: fanOut(20),
        dispatch: async () => 'ok',
      });

      expect(registry.get(handle.runId)?.sizeWarning).toBeUndefined();
      expect(logWorkflowSizeWarningMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // A resume replays agents by call sequence; a clock or a random draw changes
  // the sequence. Refused before launch, with its own cause rather than the
  // syntax hint a compile failure carries.
  //
  // 日本語
  // 再開では、呼び出し順にエージェントの結果を再生します。時刻や乱数でその順序が変わり得る処理は、
  // 起動前に固有の理由を付けて拒否します。
  // コンパイル失敗の場合に出す構文の案内とは区別します。
  it('refuses a script that reads the clock before any agent runs', async () => {
    const { config } = configWithRegistry();
    const dispatch = vi.fn(async () => 'ok');
    const start = startRun(config, {
      script: "await agent('first')\nreturn await agent('stamp ' + Date.now())",
      dispatch,
    });

    await expect(start).rejects.toBeInstanceOf(WorkflowScriptNotLaunchedError);
    await expect(start).rejects.toThrow(/Date\.now\(\) on line 2/);
    await expect(start).rejects.not.toThrow(/TypeScript syntax/);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('keeps the syntax hint on a compile failure', async () => {
    const { config } = configWithRegistry();
    await expect(
      startRun(config, {
        script: "const target: string = 'x'\nawait agent(target)",
        dispatch: async () => 'ok',
      }),
    ).rejects.toThrow(/TypeScript syntax/);
  });
});
