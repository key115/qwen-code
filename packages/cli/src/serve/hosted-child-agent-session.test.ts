/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { managedExtensionRecordKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-projection.js';
import {
  CHILD_NOTIFICATION_INLINE_LIMIT,
  childResultNotificationText,
  childRunEndedText,
  childWorkspaceOutcomeText,
  HostedChildAgentSession,
  parseChildWorkspaceReceipt,
  type ChildAgentLaunchParams,
  type WorkflowLaunchParams,
} from './hosted-child-agent-session.js';
import {
  decodeWorkflowLaunchEnvelope,
  MANAGED_CHILD_LIMITS,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-operations.js';
import { HostedChildRunSession } from './hosted-child-run-session.js';

// 【補足】このファイルの役割: hosted-child-agent-session.ts の単体テスト。
// 親セッションから起動される子エージェント（child_agent）とワークフロー（workflow）の
// ライフサイクル（admit → dispatchStarted → attach → settle → accept → consume）を、
// 本物の LocalManagedSessionAuthority と一時ディレクトリ上のリソースストアで検証する。
// 前半は純粋関数（通知テキスト生成 childResultNotificationText、子 Workspace の受領証
// パース parseChildWorkspaceReceipt / 結果文言 childWorkspaceOutcomeText）のテスト、
// 後半は HostedChildAgentSession の状態遷移・冪等性・再オープン後の挙動のテスト。

// The H4b gates are real: the kind gate admits `child_agent` and
// `workflow` (the workflow runtime slice, #13803) and `child_acceptance`
// sits in the plain enabled list, so this suite drives the hosted
// orchestrator with no enablement mock for those. One case plants an H3
// background Shell record; the flag lifts the kind gate for its planting
// only.
//
// 日本語
// H4b のゲートは本物を使う: kind ゲートは `child_agent` と `workflow`（ワークフロー
// ランタイムのスライス, #13803）を許可し、`child_acceptance` は通常の有効リストに
// 入っているので、これらについては有効化のモックなしでホスト側オーケストレーターを動かす。
// 1 つのケースだけ H3 のバックグラウンド Shell レコードを仕込むので、そのときだけ
// フラグで kind ゲートを外す。
// 【補足】enablement.shellKind が true かつ kind==='shell' のときだけチェックを素通りさせ、
// それ以外は本物の assertManagedSessionChildRunKindEnabled を呼ぶ。afterEach で false に戻す。
const enablement = vi.hoisted(() => ({
  shellKind: false,
}));

vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js')
      >();
    return {
      ...actual,
      assertManagedSessionChildRunKindEnabled: (kind: string) => {
        if (!(kind === 'shell' && enablement.shellKind)) {
          actual.assertManagedSessionChildRunKindEnabled(kind);
        }
      },
    };
  },
);

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const sessionKey = {
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  sessionId,
};

// 【補足】共通の固定値。TASK_ID は child_run 'run-1' のタスク ID、DEFINITION は子エージェントの
// 定義（ID・リビジョン・ダイジェスト）、BINDING はランタイムへの束縛情報。
const TASK_ID = `task_${managedExtensionRecordKey(sessionId, 'child_run', 'run-1')}`;

const DEFINITION = {
  definitionId: 'agent-main',
  definitionRevision: 3,
  definitionDigest: 'f'.repeat(64),
};

const BINDING = { runtimeBindingId: 'binding-1', generation: '1' };

const temporaryDirectories = new Set<string>();

afterEach(async () => {
  enablement.shellKind = false;
  for (const directory of temporaryDirectories) {
    await fs.rm(directory, { recursive: true, force: true });
  }
  temporaryDirectories.clear();
});

interface Harness {
  readonly runtimeBaseDir: string;
  readonly transcriptPath: string;
  readonly store: LocalManagedSessionResourceStore;
  now: number;
}

async function createHarness(): Promise<Harness> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-hosted-agent-'));
  temporaryDirectories.add(root);
  const runtimeBaseDir = path.join(root, 'runtime');
  const transcriptPath = path.join(root, 'chats', `${sessionId}.jsonl`);
  await fs.mkdir(runtimeBaseDir, { recursive: true });
  await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
  return {
    runtimeBaseDir,
    transcriptPath,
    store: LocalManagedSessionResourceStore.create({
      runtimeBaseDir,
      sessionKey,
    }),
    now: 1_000,
  };
}

// 【補足】書き込みリースを取って LocalManagedSessionAuthority を開き、run を実行する。
// create: false なら既存ジャーナルを読み直して開く（= 再起動後の再オープンを模擬）。
// HostedChildAgentSession の生成は各テスト側で行う。
async function withAuthority<T>(
  harness: Harness,
  run: (authority: LocalManagedSessionAuthority) => Promise<T>,
  options: { create?: boolean } = {},
): Promise<T> {
  const lease = await SessionWriterLease.acquire({
    runtimeBaseDir: harness.runtimeBaseDir,
    sessionId,
    transcriptPath: harness.transcriptPath,
  });
  try {
    const create =
      options.create === false
        ? undefined
        : {
            agentId: 'agent-main',
            modelKey: 'model-1',
            definitionRef: await harness.store.publish(
              'managed-definition',
              Buffer.from('{}', 'utf8'),
            ),
            rootSnapshotRef: await harness.store.publish(
              'managed-root',
              Buffer.from('{}', 'utf8'),
            ),
            createdBy: 'daemon',
          };
    const authority = await LocalManagedSessionAuthority.open({
      journal: LocalJsonlManagedSessionJournalStore.fromLease(
        lease,
        sessionKey,
      ),
      sessionKey,
      cwd: '/workspace',
      version: 'test',
      resources: harness.store,
      now: () => harness.now,
      ...(create === undefined ? {} : { create }),
    });
    return await run(authority);
  } finally {
    await lease.release().catch(() => undefined);
  }
}

// 【補足】子エージェント起動パラメーターのテスト用ファクトリ（既定は shared ワークスペース、
// completion='sent'）。overrides で一部だけ差し替える。
function launchParams(
  overrides: Partial<ChildAgentLaunchParams> = {},
): ChildAgentLaunchParams {
  return {
    childRunId: 'run-1',
    ownerScopeId: 'scope-main',
    rootSessionId: sessionId,
    completion: 'sent',
    description: 'audit the diff',
    prompt: 'review the change',
    definition: DEFINITION,
    workspaceMode: 'shared',
    workingDirectory: '.',
    executionCallId: 'call-1',
    ...overrides,
  };
}

// 【補足】'run-1' を admit → dispatchStarted → attach（子セッション 'session-child' に接続）
// まで進める共通の前準備。確定（settle）系のテストの出発点。
async function settleThroughAttach(
  children: HostedChildAgentSession,
): Promise<void> {
  await children.admit(launchParams());
  await children.dispatchStarted('run-1', {
    dispatchId: 'dispatch-1',
    runtime: BINDING,
  });
  await children.attach('run-1', 'session-child');
}

// 【補足】子の結果を親 Turn に知らせる通知テキスト（XML 風タグ）の生成関数のテスト。
// 通知はモデルへの入力になるため、XML エスケープ・サイズ上限・制御文字除去が重要。
describe('childResultNotificationText', () => {
  // 【補足】プラン承認依頼（plan）は XML エスケープされ、巨大な結果より前に置かれること。
  // 結果は切り詰められても、全体が CHILD_NOTIFICATION_INLINE_LIMIT 以内に収まること。
  it('keeps the escaped plan ahead of a truncated result', () => {
    const text = childResultNotificationText({
      taskId: 'task-1',
      kind: 'child_agent',
      description: 'plan',
      text: 'x'.repeat(100000),
      plan: { requestId: 'request-1', revision: 2, text: '<read> & wait' },
    });
    expect(text).toContain(
      '<plan-approval-request request="request-1" revision="2">\n&lt;read&gt; &amp; wait',
    );
    expect(text.indexOf('</plan-approval-request>')).toBeLessThan(
      text.indexOf('<result>'),
    );
    expect(text).toContain('truncated');
    expect(Buffer.byteLength(JSON.stringify({ text }))).toBeLessThanOrEqual(
      CHILD_NOTIFICATION_INLINE_LIMIT,
    );
  });
  // 【補足】上限よりずっと小さい結果（マルチバイトの中国語）は加工されずにそのまま入ること。
  it('round-trips a result far below the inline cap untouched', () => {
    const notification = childResultNotificationText({
      taskId: TASK_ID,
      kind: 'child_agent',
      description: 'audit the diff',
      text: '审阅通过,生成文件两份。',
    });
    expect(notification).toContain(`<task-id>${TASK_ID}</task-id>`);
    expect(notification).toContain('<result>审阅通过,生成文件两份。</result>');
    expect(notification).not.toContain('truncated');
    expect(notification).not.toContain('prompt:callId');
    // R1-14: the kind element names the record's own kind — a child agent
    // completion never reads as a workflow one to the waiting parent turn.
    //
    // 日本語
    // R1-14: kind 要素にはレコード自身の種別が入る。待っている親 Turn から見て、
    // 子エージェントの完了がワークフローの完了として読まれることはない。
    expect(notification).toContain('<kind>child_agent</kind>');
    expect(Buffer.byteLength(notification, 'utf8')).toBeLessThan(
      CHILD_NOTIFICATION_INLINE_LIMIT,
    );
  });

  // 【補足】'<' だらけの結果は '&lt;'（4 倍）に膨らむ。エスケープ・JSON シリアライズ後の
  // バイト数で上限判定し、切り詰めた旨と「全文は受理レコードにある」旨を書くこと。
  it('bounds an XML-hostile result under the packaged-input budget', () => {
    // The real-stack B1/B1b finding: 20 KiB of '<' escapes beyond the
    // JSON-serialized cap of the bundled input, then of the wake turn's
    // own managed-message — the bound is serialized bytes, not the XML.
    //
    // 日本語
    // 実環境での B1/B1b の指摘: 20 KiB の '<' はエスケープされると、まず束ねられた入力の
    // JSON シリアライズ上限を超え、次に wake Turn 自身の managed-message の上限も超える。
    // 上限の基準は XML ではなく、シリアライズ後のバイト数である。
    const notification = childResultNotificationText({
      taskId: TASK_ID,
      kind: 'child_agent',
      description: 'audit',
      text: '<'.repeat(20 * 1024),
    });
    expect(
      Buffer.byteLength(JSON.stringify({ text: notification }), 'utf8'),
    ).toBeLessThanOrEqual(CHILD_NOTIFICATION_INLINE_LIMIT);
    expect(notification).toContain('&lt;');
    expect(notification).toContain('truncated: the full result is on the');
    expect(notification).toContain('acceptance record');
  });

  // 【補足】改行は残しつつ、表示制御文字（U+202A, U+202E などの双方向テキスト制御）は
  // 取り除くこと。制御文字で表示を偽装する攻撃（Trojan Source 系）への対策。
  it('keeps the result newlines while stripping display controls', () => {
    const notification = childResultNotificationText({
      taskId: TASK_ID,
      kind: 'child_agent',
      description: 'audit',
      text: 'first line\u202a\nsecond line\u202e\n- item A',
    });
    expect(notification).toContain(
      '<result>first line\nsecond line\n- item A</result>',
    );
  });
});

const CHILD_WORKSPACE_ID = 'a'.repeat(32);
const RESULT_PIN = `refs/qwen/child-workspaces/${CHILD_WORKSPACE_ID}/result`;

// 【補足】子 Workspace（worktree 等）の結果を含む受領証 JSON を作るファクトリ。
// RESULT_PIN は子の作業結果を保存する Git 参照（refs/qwen/child-workspaces/<id>/result）。
// workspace を省略すると workspace 欄の無い受領証になる。
function receipt(workspace?: Record<string, unknown>): Buffer {
  return Buffer.from(
    JSON.stringify({
      childSessionId: 'session-child',
      turnId: 'turn-c1',
      status: 'completed',
      completedAt: 1,
      ...(workspace === undefined ? {} : { workspace }),
    }),
    'utf8',
  );
}

// 【補足】子が独自の作業ツリー（worktree）で作業した場合、その変更を親の Workspace に
// マージした結果（merged / conflicted / blocked / discarded）が受領証で報告される。
// それをパース・文言化する関数群のテスト。
describe('child Workspace receipt (#13753 I2)', () => {
  // 【補足】正しい形の受領証から merged / conflicted / blocked をそれぞれ読み取れること。
  it('reads each outcome the relay reports', () => {
    expect(
      parseChildWorkspaceReceipt(
        receipt({
          mode: 'worktree',
          childWorkspaceId: CHILD_WORKSPACE_ID,
          outcome: 'merged',
          code: 'merged',
        }),
      ),
    ).toEqual({
      outcome: 'merged',
      code: 'merged',
      conflictPaths: [],
      omittedConflictPaths: 0,
    });
    expect(
      parseChildWorkspaceReceipt(
        receipt({
          mode: 'worktree',
          childWorkspaceId: CHILD_WORKSPACE_ID,
          outcome: 'conflicted',
          code: 'conflicted',
          conflictPaths: ['src/a.ts', 'b.md'],
          omittedConflictPaths: 3,
          resultRef: RESULT_PIN,
        }),
      ),
    ).toEqual({
      outcome: 'conflicted',
      code: 'conflicted',
      conflictPaths: ['src/a.ts', 'b.md'],
      omittedConflictPaths: 3,
      resultRef: RESULT_PIN,
    });
    expect(
      parseChildWorkspaceReceipt(
        receipt({
          mode: 'worktree',
          childWorkspaceId: CHILD_WORKSPACE_ID,
          outcome: 'blocked',
          code: 'child_workspace_diverged',
        }),
      ),
    ).toMatchObject({ outcome: 'blocked', code: 'child_workspace_diverged' });
  });

  // 【補足】形が崩れた受領証（JSON でない、mode が worktree でない、未知の outcome、
  // コードに不正文字、パスが配列でない、resultRef が所定の名前空間外、件数が負・小数・
  // 文字列など）はすべて undefined を返すこと。子が書いた値は信用できないための防御。
  it('answers nothing for a receipt off the shape', () => {
    const valid = {
      mode: 'worktree',
      childWorkspaceId: CHILD_WORKSPACE_ID,
      outcome: 'merged',
      code: 'merged',
    };
    for (const bytes of [
      Buffer.from('not json', 'utf8'),
      Buffer.from('null', 'utf8'),
      receipt(),
      receipt({ ...valid, mode: 'shared' }),
      receipt({ ...valid, outcome: 'landed' }),
      receipt({ ...valid, code: 'Merged; rm -rf' }),
      receipt({ ...valid, conflictPaths: 'src/a.ts' }),
      receipt({ ...valid, conflictPaths: [1] }),
      receipt({ ...valid, resultRef: 'refs/heads/main' }),
      receipt({ ...valid, omittedConflictPaths: -1 }),
      receipt({ ...valid, omittedConflictPaths: 1.5 }),
      receipt({ ...valid, omittedConflictPaths: '2' }),
      Buffer.from('{"workspace":[]}', 'utf8'),
    ]) {
      expect(parseChildWorkspaceReceipt(bytes)).toBeUndefined();
    }
  });

  // 【補足】マージ結果をモデル向けの英文にすること。競合パスは引用符で囲み、制御文字は
  // 除去・エスケープし、件数が多いときは「, and N more」で省略して 5 KiB 未満に収めること。
  it('renders the outcome for the model, quoting and bounding the paths', () => {
    expect(
      childWorkspaceOutcomeText({
        outcome: 'merged',
        code: 'merged',
        conflictPaths: [],
        omittedConflictPaths: 0,
      }),
    ).toBe('merged into this Workspace as uncommitted changes.');
    expect(
      childWorkspaceOutcomeText({
        outcome: 'blocked',
        code: 'child_workspace_diverged',
        conflictPaths: [],
        omittedConflictPaths: 0,
        resultRef: RESULT_PIN,
      }),
    ).toBe(
      `merge blocked (child_workspace_diverged); the child's changes did not land; the child's work is kept at ${RESULT_PIN}.`,
    );
    expect(
      childWorkspaceOutcomeText({
        outcome: 'discarded',
        code: 'discarded',
        conflictPaths: [],
        omittedConflictPaths: 0,
      }),
    ).toBe("discarded; the child's changes did not land.");
    // A child chose these names: display controls are stripped and each
    // name is quoted, so a newline cannot forge a line of its own.
    //
    // 日本語
    // これらの名前は子が選んだもの: 表示制御文字は除去され、各名前は引用符で囲まれるので、
    // 改行で独自の行を偽造することはできない。
    expect(
      childWorkspaceOutcomeText({
        outcome: 'conflicted',
        code: 'conflicted',
        conflictPaths: [
          'src/a.ts',
          'evil\u202e\nname',
          'line\u2028para\u2029end',
        ],
        omittedConflictPaths: 0,
        resultRef: RESULT_PIN,
      }),
    ).toBe(
      `merge conflicted at "src/a.ts", "evil\\nname", "line\\u2028para\\u2029end"; the child's changes did not land; the child's work is kept at ${RESULT_PIN}.`,
    );
    // The receipt's own omissions count toward the paths left unnamed.
    // 受領証自身が省略した件数も、名前を出さなかったパスの数に加算される。
    expect(
      childWorkspaceOutcomeText({
        outcome: 'conflicted',
        code: 'conflicted',
        conflictPaths: ['a.ts'],
        omittedConflictPaths: 4,
      }),
    ).toBe(
      `merge conflicted at "a.ts", and 4 more; the child's changes did not land.`,
    );
    const many = childWorkspaceOutcomeText({
      outcome: 'conflicted',
      code: 'conflicted',
      conflictPaths: Array.from(
        { length: 100 },
        (_, index) => `${'d'.repeat(200)}/${index}`,
      ),
      omittedConflictPaths: 0,
    });
    expect(Buffer.byteLength(many, 'utf8')).toBeLessThan(5 * 1024);
    expect(many).toMatch(/, and \d+ more; /);
    expect(childWorkspaceOutcomeText(undefined)).toContain(
      'the merge outcome is unavailable',
    );
  });

  // 【補足】通知テキストで <workspace> 要素が <status> の直後に（XML エスケープ済みで）
  // 置かれ、workspace を渡さなければ要素自体が出ないこと。
  it('puts the outcome beside the status in the notification', () => {
    const notification = childResultNotificationText({
      taskId: TASK_ID,
      kind: 'child_agent',
      description: 'audit',
      text: 'done',
      workspace: 'merge conflicted at "<a>"; kept.',
    });
    expect(notification).toContain(
      '<status>completed</status>\n<workspace>merge conflicted at &quot;&lt;a&gt;&quot;; kept.</workspace>\n<summary>',
    );
    expect(
      childResultNotificationText({
        taskId: TASK_ID,
        kind: 'child_agent',
        description: 'audit',
        text: 'done',
      }),
    ).not.toContain('<workspace>');
  });

  // 【補足】end-to-end 寄りの検証: 3 つの workspaceMode それぞれで子を完了・受理させ、
  // 親への入力（input.accepted の contentRef が指すテキスト）に何が書かれるかを見る。
  // 受領証が同じでも、レコードの mode が worktree のときだけ merged が反映される。
  it("carries a worktree child's outcome into its wake notification", async () => {
    for (const workspaceMode of ['worktree', 'shared', 'snapshot'] as const) {
      const harness = await createHarness();
      await withAuthority(harness, async (authority) => {
        const children = new HostedChildAgentSession(
          { authority, resources: harness.store },
          sessionKey,
        );
        await children.admit(launchParams({ workspaceMode }));
        expect(children.record('run-1')!.workspaceMode).toBe(workspaceMode);
        await children.dispatchStarted('run-1', {
          dispatchId: 'dispatch-1',
          runtime: BINDING,
        });
        await children.attach('run-1', 'session-child');
        await children.settleCompleted('run-1', {
          result: Buffer.from('done', 'utf8'),
          receipt: receipt({
            mode: 'worktree',
            childWorkspaceId: CHILD_WORKSPACE_ID,
            outcome: 'merged',
            code: 'merged',
          }),
        });
        await children.accept('run-1', {
          notification: { description: 'audit the diff' },
        });
        const input = authority
          .readEvents({ afterSequence: 0, limit: 64 })
          .find((event) => event.kind === 'input.accepted')!;
        const contentRef = (input.payload as Record<string, unknown>)[
          'contentRef'
        ] as Parameters<typeof harness.store.read>[0];
        const text = JSON.parse(
          (await harness.store.read(contentRef)).toString('utf8'),
        ).text as string;
        // Only the record's own mode decides: a shared child's receipt
        // never speaks for a Workspace it did not have, and a snapshot's
        // copy is always discarded (#13753 I3).
        //
        // 日本語
        // 決め手はレコード自身の mode だけ: shared の子の受領証が、持っていない
        // Workspace について語ることはなく、snapshot のコピーは常に破棄される（#13753 I3）。
        if (workspaceMode === 'worktree') {
          expect(text).toContain(
            '<workspace>merged into this Workspace as uncommitted changes.</workspace>',
          );
        } else {
          expect(text).not.toContain('<workspace>');
        }
      });
    }
  });

  // #13858 R3-4: a re-driven launch whose member preamble grew past the
  // envelope bound since the commit still names its committed record — the
  // encode belongs to the fresh launch alone, never to the replay.
  //
  // 日本語
  // #13858 R3-4: コミット後にメンバー用の前置き（preamble）が伸びてエンベロープ上限を
  // 超えた状態で再駆動された起動でも、コミット済みのレコードを指し示す。
  // エンコード（と上限チェック）は新規起動だけのもので、リプレイには適用しない。
  // 【補足】prompt を上限超えに膨らませても、sentPrompt（実際に送った文面）が一致すれば
  // 同じ inputRef が返ることを確認している。
  it('replays a launch whose restatement no longer fits the envelope bound', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      const committed = await children.admit(launchParams());
      const sent = launchParams().prompt;
      const restated = await children.admit({
        ...launchParams(),
        prompt: `${'p'.repeat(MANAGED_CHILD_LIMITS.maxEnvelopeBytes)}\n\n${sent}`,
        sentPrompt: sent,
      });
      expect(restated.inputRef).toEqual(committed.inputRef);
      expect(restated.envelope.prompt).toBe(sent);
    });
  });

  // 【補足】同じ childRunId の再 admit は、同一内容なら冪等に通るが、隔離モード
  // （workspaceMode）が違えば「different evidence」で拒否され、記録は変わらないこと。
  it('refuses a replayed launch that names another isolation', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await children.admit(launchParams({ workspaceMode: 'worktree' }));
      await children.admit(launchParams({ workspaceMode: 'worktree' }));
      await expect(
        children.admit(launchParams({ workspaceMode: 'shared' })),
      ).rejects.toThrow('different evidence');
      expect(children.record('run-1')!.workspaceMode).toBe('worktree');
    });
  });
});

// 【補足】HostedChildAgentSession の状態遷移を検証するテスト群。
// completion には 2 種類ある:
// - 'sent': 子の完了を親セッションへの新しい入力（通知 + wake）として届ける（バックグラウンド向け）
// - 'tool': 親のツール呼び出しの戻り値として返す（フォアグラウンド向け、入力は作らない）
// 配信（delivery）状態は accepting → accepted → consumed と進む。
describe('hosted child agent session (H4b)', () => {
  // 【補足】'sent' の全行程: admit で taskViews が pending → 完了・受理（accept）で
  // domain.committed / input.accepted / wake.requested が 1 トランザクションで並ぶ →
  // markAccepted → markConsumed で child_run と child_acceptance の両方が consumed になる。
  it('chains the sent arm into a wake-carrying acceptance', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await children.admit(launchParams());
      expect(authority.taskViews()).toEqual([
        {
          taskId: TASK_ID,
          sessionId,
          kind: 'child_agent',
          state: 'pending',
          runtimeState: 'unbound',
          definitionRevision: 3,
          createdAt: 1_000,
          startedAt: null,
          settledAt: null,
        },
      ]);
      await children.dispatchStarted('run-1', {
        dispatchId: 'dispatch-1',
        runtime: BINDING,
      });
      await children.attach('run-1', 'session-child');
      const resultRef = await children.settleCompleted('run-1', {
        result: Buffer.from('审阅通过,生成文件两份。', 'utf8'),
        receipt: Buffer.from(
          '{"outcome":"settled","turnId":"turn-c1"}',
          'utf8',
        ),
      });
      expect(resultRef.kind).toBe('managed-child-result');
      harness.now = 2_000;
      await children.accept('run-1', {
        notification: { description: 'audit the diff' },
      });
      // The acceptance and its notification input + wake ride one
      // transaction: domain.committed then input.accepted/wake.requested.
      //
      // 日本語
      // 受理と、その通知入力 + wake は 1 つのトランザクションで運ばれる:
      // domain.committed の後に input.accepted / wake.requested が続く。
      // 【補足】別々にコミットすると、途中でクラッシュしたとき「受理済みなのに親が起きない」
      // 状態が生じうるため。
      const events = authority.readEvents({ afterSequence: 0, limit: 64 });
      const kinds = events.map((event) => event.kind);
      const acceptanceIndex = kinds.lastIndexOf('domain.committed');
      expect(kinds.slice(acceptanceIndex)).toEqual([
        'domain.committed',
        'input.accepted',
        'wake.requested',
      ]);
      const input = events[acceptanceIndex + 1]!;
      expect(input.kind).toBe('input.accepted');
      expect((input.payload as Record<string, unknown>)['source']).toBe(
        'child_agent',
      );
      expect(authority.taskViews()[0]).toMatchObject({
        kind: 'child_agent',
        state: 'completed',
      });
      await children.markAccepted('run-1');
      await children.markConsumed('run-1');
      const record = children.record('run-1')!;
      expect(record.run.delivery).toEqual({
        target: 'session',
        state: 'consumed',
      });
      expect(children.acceptance('run-1')!.run.delivery).toEqual({
        target: 'session',
        state: 'consumed',
      });
    });
  });

  // 【補足】競合順序のテスト: 親の wake Turn が通知を消費（markConsumed）した方が、
  // 中継（relay）の markAccepted より先に来た場合でも、accepting → accepted → consumed の
  // 順で 2 リビジョンが記録され、遅れて来た markAccepted は何もしない（巻き戻さない）こと。
  it('a consumption that outruns the delivered step still lands in order', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await settleThroughAttach(children);
      await children.settleCompleted('run-1', {
        result: Buffer.from('{"ok":true}', 'utf8'),
        receipt: Buffer.from('{}', 'utf8'),
      });
      await children.accept('run-1', {
        notification: { description: 'audit the diff' },
      });
      expect(children.record('run-1')!.run.delivery).toEqual({
        target: 'session',
        state: 'accepting',
      });
      // The wake turn consumed before the relay's accepted commit landed:
      // accepting → accepted → consumed in two ordered revisions.
      //
      // 日本語
      // 中継の accepted コミットが届く前に wake Turn が消費した:
      // accepting → accepted → consumed の 2 つの順序付きリビジョンになる。
      await children.markConsumed('run-1');
      expect(children.record('run-1')!.run.delivery).toEqual({
        target: 'session',
        state: 'consumed',
      });
      expect(children.acceptance('run-1')!.run.delivery).toEqual({
        target: 'session',
        state: 'consumed',
      });
      // The relay's later accepted is now a no-op, not a rewinding commit.
      // 中継から後で届く accepted は何もしない。状態を巻き戻すコミットにはならない。
      const eventsBefore = authority.readEvents({
        afterSequence: 0,
        limit: 64,
      }).length;
      await children.markAccepted('run-1');
      expect(authority.readEvents({ afterSequence: 0, limit: 64 }).length).toBe(
        eventsBefore,
      );
      expect(children.record('run-1')!.run.delivery).toEqual({
        target: 'session',
        state: 'consumed',
      });
    });
  });

  // 【補足】completion='tool' の場合、accept は domain.committed だけを書き、親への入力や
  // wake は作らないこと（結果は親のツール呼び出し call-1 に直接返るため）。
  it('commits the tool-arm acceptance alone, without any input', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await children.admit(launchParams({ completion: 'tool' }));
      await children.dispatchStarted('run-1', {
        dispatchId: 'dispatch-1',
        runtime: BINDING,
      });
      await children.attach('run-1', 'session-child');
      await children.settleCompleted('run-1', {
        result: Buffer.from('{"summary":"clean"}', 'utf8'),
        receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
      });
      const before = authority.readEvents({
        afterSequence: 0,
        limit: 64,
      }).length;
      await children.accept('run-1');
      const events = authority.readEvents({ afterSequence: 0, limit: 64 });
      expect(events.slice(before).map((event) => event.kind)).toEqual([
        'domain.committed',
      ]);
      const acceptance = children.acceptance('run-1')!;
      expect(acceptance.parentExecutionCallId).toBe('call-1');
    });
  });

  // 【補足】新しい HostedChildAgentSession インスタンス（= Harness の差し替え後）から同じ
  // 操作をもう一度呼んでも、イベントが 1 件も増えないこと（コマンド ID または内容一致で冪等）。
  it('replays the same verbs into the same revisions', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await settleThroughAttach(children);
      await children.settleCompleted('run-1', {
        result: Buffer.from('{"ok":true}', 'utf8'),
        receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
      });
      await children.accept('run-1', {
        notification: { description: 'audit the diff' },
      });
      await children.markAccepted('run-1');
      const eventsBefore = authority.readEvents({
        afterSequence: 0,
        limit: 64,
      }).length;
      // Restarting the funnel (a harness replacement) must not restate any
      // already-committed revision: every verb is replay-safe by command id
      // or by deep-equal skip.
      //
      // 日本語
      // 集約口を作り直しても（Harness の差し替え）、コミット済みのリビジョンを書き直しては
      // ならない: すべての操作はコマンド ID か内容一致スキップによってリプレイ安全である。
      const restarted = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await restarted.dispatchStarted('run-1', {
        dispatchId: 'dispatch-1',
        runtime: BINDING,
      });
      await restarted.attach('run-1', 'session-child');
      await restarted.accept('run-1', {
        notification: { description: 'audit the diff' },
      });
      await restarted.markAccepted('run-1');
      expect(authority.readEvents({ afterSequence: 0, limit: 64 }).length).toBe(
        eventsBefore,
      );
    });
  });

  // 【補足】ジャーナルを閉じて開き直した（create:false）後でも、taskViews と
  // child_run / child_acceptance の状態（accepted）がジャーナルから正しく復元されること。
  it('rebuilds the chains after a reopen', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await settleThroughAttach(children);
      await children.settleCompleted('run-1', {
        result: Buffer.from('{"ok":true}', 'utf8'),
        receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
      });
      await children.accept('run-1', {
        notification: { description: 'audit the diff' },
      });
      await children.markAccepted('run-1');
    });
    await withAuthority(
      harness,
      async (authority) => {
        expect(authority.taskViews()).toEqual([
          {
            taskId: TASK_ID,
            sessionId,
            kind: 'child_agent',
            state: 'completed',
            runtimeState: null,
            definitionRevision: 3,
            createdAt: 1_000,
            startedAt: 1_000,
            settledAt: 1_000,
          },
        ]);
        const children = new HostedChildAgentSession(
          { authority, resources: harness.store },
          sessionKey,
        );
        expect(children.record('run-1')!.run.delivery).toEqual({
          target: 'session',
          state: 'accepted',
        });
        expect(children.acceptance('run-1')!.run.delivery).toEqual({
          target: 'session',
          state: 'accepted',
        });
      },
      { create: false },
    );
  });

  // 【補足】64 KiB を 1 バイトでも超える結果は byte_limit で拒否され、run は running の
  // まま（確定しない）であること。
  it('refuses settling a result beyond the copy bound', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await settleThroughAttach(children);
      // The bound is pinned to the parent Session's durable inline limit:
      // one byte over it already takes the named byte_limit refusal.
      //
      // 日本語
      // 上限は親 Session の永続インライン上限に合わせてある: 1 バイト超えただけで
      // byte_limit という名前付きの拒否になる。
      await expect(
        children.settleCompleted('run-1', {
          result: Buffer.alloc(64 * 1024 + 1, 65),
          receipt: Buffer.from('{}', 'utf8'),
        }),
      ).rejects.toThrow('byte_limit');
      expect(children.record('run-1')!.run.state).toBe('running');
    });
  });

  // 【補足】停止の連鎖: requestStop で stopRequested=true（run は running、
  // runtimeState は draining = 停止処理中）→ settleCancelled(started:false) で
  // cancelled / not_started_proven になり、配信も cancelled になること。
  it('commits the cancel cascade revisions', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await children.admit(launchParams());
      await children.dispatchStarted('run-1', {
        dispatchId: 'dispatch-1',
        runtime: BINDING,
      });
      await children.requestStop('run-1');
      expect(children.record('run-1')).toMatchObject({
        stopRequested: true,
        run: { state: 'running' },
      });
      expect(authority.taskViews()[0]).toMatchObject({
        state: 'running',
        runtimeState: 'draining',
      });
      await children.settleCancelled('run-1', { started: false });
      expect(children.record('run-1')).toMatchObject({
        stopReason: 'stop_requested',
        run: {
          state: 'cancelled',
          execution: 'not_started_proven',
          delivery: { target: 'session', state: 'cancelled' },
        },
      });
    });
  });

  // 【補足】activeChildRunsOf(scope) は指定スコープの「実行中」の子だけを数えること。
  // 完了（run-1）やキャンセル（run-3）したもの、別スコープのものは含まない。
  // 同時実行数の上限判定に使われる。
  it('counts only the active children of the scope', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      expect(children.activeChildRunsOf('scope-main')).toHaveLength(0);
      await settleThroughAttach(children);
      await children.admit(
        launchParams({ childRunId: 'run-2', executionCallId: 'call-2' }),
      );
      expect(
        children.activeChildRunsOf('scope-main').map((run) => run.childRunId),
      ).toEqual(['run-1', 'run-2']);
      expect(children.activeChildRunsOf('scope-other')).toHaveLength(0);
      await children.settleCompleted('run-1', {
        result: Buffer.from('{"ok":true}', 'utf8'),
        receipt: Buffer.from('{}', 'utf8'),
      });
      await children.admit(
        launchParams({ childRunId: 'run-3', executionCallId: 'call-3' }),
      );
      await children.settleCancelled('run-3', { started: false });
      expect(
        children.activeChildRunsOf('scope-main').map((run) => run.childRunId),
      ).toEqual(['run-2']);
    });
  });

  // H4c/#13803: the quotas count child Sessions, so a workflow child
  // spends the same concurrency and launch budget a child agent does —
  // and the kind-parametric funnel reads it back as its own kind.
  //
  // 日本語
  // H4c/#13803: 割り当て（quota）は子 Session の数で数えるので、ワークフローの子も
  // 子エージェントと同じ同時実行枠・起動予算を消費する。kind をパラメーターに取る
  // 集約口は、それを自分の kind（workflow）として読み戻す。
  // 【補足】ここでは workflow レコードを authority.commitExtensionRecord で直接仕込んでいる。
  it('counts a workflow child against the scope quotas', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      const { inputRef } = await children.admit(launchParams());
      await authority.commitExtensionRecord(
        {
          operation: 'commitChildRunRecord',
          commandId: 'workflow-1:1',
          sessionKey,
          contentDigest: 'd'.repeat(64),
        },
        {
          domain: 'child_run',
          record: {
            ...children.record('run-1')!,
            kind: 'workflow',
            childRunId: 'workflow-1',
            inputRef,
          },
        },
        { class: 'trusted_entry' },
      );
      expect(
        children
          .launchedChildRunsOf('scope-main')
          .map((run) => [run.kind, run.childRunId]),
      ).toEqual([
        ['child_agent', 'run-1'],
        ['workflow', 'workflow-1'],
      ]);
      expect(children.activeChildRunsOf('scope-main')).toHaveLength(2);
      expect(children.record('workflow-1')).toMatchObject({
        kind: 'workflow',
        childRunId: 'workflow-1',
      });
    });
  });

  // The hosted turn keys a background Shell and a child Session by the same
  // owner scope, the Session, yet a Shell is no child Session: it spends
  // neither the concurrency cap nor the launch budget.
  //
  // 日本語
  // ホスト側 Turn はバックグラウンド Shell と子 Session を同じ所有スコープ（Session）で
  // キー付けするが、Shell は子 Session ではない: 同時実行上限も起動予算も消費しない。
  // 【補足】どちらも child_run ドメインに入るため、kind で区別できていることを確認する。
  it('leaves a background Shell of the same scope out of the quotas', async () => {
    enablement.shellKind = true;
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const store = { authority, resources: harness.store };
      const children = new HostedChildAgentSession(store, sessionKey);
      await children.admit(launchParams());
      await new HostedChildRunSession(store, sessionKey).admit({
        shellId: 'shell-1',
        ownerScopeId: 'scope-main',
        executionCallId: 'call-shell',
        args: { command: 'sleep 60', is_background: true },
      });
      expect(authority.extensionRecordsInDomain('child_run')).toHaveLength(2);
      expect(
        children.launchedChildRunsOf('scope-main').map((run) => run.childRunId),
      ).toEqual(['run-1']);
      expect(children.activeChildRunsOf('scope-main')).toHaveLength(1);
    });
  });

  // #14387: a recovery-blocked run is parked — evidence of an unwitnessed
  // execution, never live work — so it holds no launch-admission slot:
  // a full scope of blocked children must not refuse the next launch.
  //
  // 日本語
  // #14387: 回復ブロック状態の run は停留している（誰も見届けていない実行の証拠であり、
  // 生きた作業ではない）ので、起動受付の枠を占有しない。ブロックされた子でスコープが
  // 埋まっていても、次の起動を拒否してはならない。
  it('does not count a recovery-blocked run against the scope concurrency cap', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      // Four children each dispatch, then block on a lost generation.
      // 4 つの子がそれぞれ dispatch し、その後ランタイム世代の喪失でブロックされる。
      // 【補足】ループ回数は MANAGED_CHILD_LIMITS.maxActivePerScope（スコープの同時実行上限）。
      for (let i = 1; i <= MANAGED_CHILD_LIMITS.maxActivePerScope; i++) {
        await children.admit(
          launchParams({
            childRunId: `run-${i}`,
            executionCallId: `call-${i}`,
          }),
        );
        await children.dispatchStarted(`run-${i}`, {
          dispatchId: `dispatch-${i}`,
          runtime: BINDING,
        });
        await children.settleRecoveryBlocked(`run-${i}`, {
          reason: 'runtime_lost',
        });
      }
      // The parked runs are evidence, not live work — the scope's slots
      // are all free.
      // 停留中の run は証拠であって生きた作業ではない。スコープの枠はすべて空いている。
      expect(children.activeChildRunsOf('scope-main')).toHaveLength(0);
      // ...so the next launch is admitted, past the count the blocked
      // runs would have held without the exclusion.
      //
      // 日本語
      // ……したがって次の起動は受け付けられる。除外が無ければブロック中の run が
      // 占めていたはずの件数を超えても。
      await children.admit(
        launchParams({
          childRunId: 'run-next',
          executionCallId: 'call-next',
        }),
      );
      expect(
        children.activeChildRunsOf('scope-main').map((run) => run.childRunId),
      ).toEqual(['run-next']);
    });
  });

  // #14165 FG10d: a background child's blocked line rides the blocked
  // commit and must describe that revision — never the running one it
  // replaces ("run running (unknown)" under `<status>blocked</status>`).
  //
  // 日本語
  // #14165 FG10d: バックグラウンドの子の blocked 行は blocked のコミットに載って届くので、
  // そのリビジョンを説明しなければならない。置き換えられる前の running のリビジョンを
  // 説明してはならない（`<status>blocked</status>` の下に "run running (unknown)" と出る誤り）。
  // 【補足】settleRecoveryBlocked で親に 'run-1:blocked:notify' という Turn ID の入力が
  // 作られ、その本文が blocked 状態を正しく説明していることを確認する。
  it("tells a background child's parent the run is blocked, not running", async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await children.admit(launchParams());
      await children.dispatchStarted('run-1', {
        dispatchId: 'dispatch-1',
        runtime: BINDING,
      });
      await children.attach('run-1', 'session-child');
      await children.settleRecoveryBlocked('run-1', {
        reason: 'runtime_lost',
      });
      const input = authority
        .readEvents({ afterSequence: 0, limit: 64 })
        .findLast((event) => event.kind === 'input.accepted');
      expect(input?.payload['turnId']).toBe('run-1:blocked:notify');
      const text = JSON.parse(
        (
          await harness.store.read(
            input!.payload['contentRef'] as unknown as Parameters<
              typeof harness.store.read
            >[0],
          )
        ).toString('utf8'),
      ).text as string;
      expect(text).toContain('<status>blocked</status>');
      expect(text).toContain(
        `<result>\n${childRunEndedText(children.record('run-1')!)}\n</result>`,
      );
      expect(text).toContain('recovery blocked (outcome unknown).');
      expect(text).not.toContain('running');
    });
  });

  // 【補足】accept（受理レコード作成）をしていない run に markAccepted / markConsumed を
  // 呼ぶと拒否されること。配信状態は受理レコードなしには進めない。
  it('refuses consumption steps the acceptance never reached', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await settleThroughAttach(children);
      await children.settleCompleted('run-1', {
        result: Buffer.from('{"ok":true}', 'utf8'),
        receipt: Buffer.from('{}', 'utf8'),
      });
      await expect(children.markAccepted('run-1')).rejects.toThrow(
        'reaches accepted or consumed only with its acceptance record',
      );
      await expect(children.markConsumed('run-1')).rejects.toThrow(
        'reaches accepted or consumed only with its acceptance record',
      );
    });
  });

  // 【補足】同じ内容で settleCompleted を再送したとき（応答が失われた後のリトライ想定）、
  // コミット済みの resultRef を返し、イベントを増やさないこと。
  it('reuses the committed result references on a replayed settle', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await settleThroughAttach(children);
      const payload = {
        result: Buffer.from('审阅通过', 'utf8'),
        receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
      };
      const resultRef = await children.settleCompleted('run-1', payload);
      const eventsBefore = authority.readEvents({
        afterSequence: 0,
        limit: 64,
      }).length;
      // The same replay after a lost reply answers with the committed
      // copies and no second terminal revision.
      //
      // 日本語
      // 応答が失われた後の同一リプレイには、コミット済みのコピーで答え、
      // 2 つ目の終端リビジョンは作らない。
      await expect(children.settleCompleted('run-1', payload)).resolves.toEqual(
        resultRef,
      );
      expect(authority.readEvents({ afterSequence: 0, limit: 64 }).length).toBe(
        eventsBefore,
      );
      expect(children.record('run-1')!.resultRef).toEqual(resultRef);
    });
  });

  // 【補足】確定済みの run に別の結果（バイト列が違う）で settleCompleted すると拒否され、
  // 何もコミットされないこと。結果の上書きを防ぐ。
  it('refuses a replayed settle that names different bytes', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await settleThroughAttach(children);
      await children.settleCompleted('run-1', {
        result: Buffer.from('审阅通过', 'utf8'),
        receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
      });
      const eventsBefore = authority.readEvents({
        afterSequence: 0,
        limit: 64,
      }).length;
      await expect(
        children.settleCompleted('run-1', {
          result: Buffer.from('审阅不通过', 'utf8'),
          receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
        }),
      ).rejects.toThrow('was already settled with a different result');
      expect(authority.readEvents({ afterSequence: 0, limit: 64 }).length).toBe(
        eventsBefore,
      );
      expect(children.record('run-1')!.run.state).toBe('settled');
    });
  });
});

// 【補足】ワークフロー（スクリプト + 引数で実行する子）版のテスト群。子エージェントと同じ
// HostedChildAgentSession の操作（dispatchStarted / attach / settle / accept 等）を共有し、
// 起動だけ admitWorkflow() を使う。kind='workflow' が通知・タスク表示に反映されることが要点。
describe('hosted workflow child session (#13803)', () => {
  const WORKFLOW_DEFINITION = {
    definitionId: 'workflow/audit',
    definitionRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  const SCRIPT = 'return args.x + 1;';

  function workflowParams(
    overrides: Partial<WorkflowLaunchParams> = {},
  ): WorkflowLaunchParams {
    return {
      childRunId: 'run-1',
      ownerScopeId: 'scope-main',
      rootSessionId: sessionId,
      completion: 'sent',
      script: SCRIPT,
      args: { x: 1 },
      definition: WORKFLOW_DEFINITION,
      workingDirectory: '.',
      executionCallId: 'call-1',
      ...overrides,
    };
  }

  // 【補足】ワークフローの全行程。起動エンベロープ（定義・スクリプト・引数）が
  // managed-input として保存され decode で復元できること、親への通知入力の source が
  // 'workflow' で本文に <kind>workflow</kind> が入ること、consumed まで進むことを確認する。
  it('chains a workflow launch through delivery and consumption', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      const { envelope, inputRef } =
        await children.admitWorkflow(workflowParams());
      expect(envelope.script).toBe(SCRIPT);
      expect(inputRef.kind).toBe('managed-input');
      const taskId = `task_${managedExtensionRecordKey(sessionId, 'child_run', 'run-1')}`;
      expect(authority.taskViews()).toEqual([
        {
          taskId,
          sessionId,
          kind: 'workflow',
          state: 'pending',
          runtimeState: 'unbound',
          definitionRevision: 1,
          createdAt: 1_000,
          startedAt: null,
          settledAt: null,
        },
      ]);
      expect(
        decodeWorkflowLaunchEnvelope(await harness.store.read(inputRef)),
      ).toEqual({
        definition: WORKFLOW_DEFINITION,
        script: SCRIPT,
        args: { x: 1 },
      });
      await children.dispatchStarted('run-1', {
        dispatchId: 'dispatch-1',
        runtime: BINDING,
      });
      await children.attach('run-1', 'session-child');
      const resultRef = await children.settleCompleted('run-1', {
        result: Buffer.from('{"answer":2}', 'utf8'),
        receipt: Buffer.from('{"outcome":"settled"}', 'utf8'),
      });
      await children.accept('run-1', {
        notification: { description: 'workflow/audit' },
      });
      const acceptance = children.acceptance('run-1');
      expect(acceptance).toBeDefined();
      // The notification names the record's own kind, so the wake and
      // consumption predicates see a workflow-sourced input.
      //
      // 日本語
      // 通知はレコード自身の kind を名乗るので、wake と消費の判定条件からは
      // workflow 由来の入力として見える。
      const input = authority
        .readEvents({ afterSequence: 0, limit: 64 })
        .findLast((event) => event.kind === 'input.accepted');
      expect(input?.payload['source']).toBe('workflow');
      expect(input?.payload['turnId']).toBe('run-1:accept:notify');
      // The funnel feeds the renderer the record's kind — the pure
      // renderer's own test cannot see this wiring (#13858 R2-8).
      //
      // 日本語
      // 集約口はレコードの kind を文言生成関数に渡す。この配線は、純粋関数である
      // 文言生成関数単体のテストからは見えない（#13858 R2-8）。
      const notified = JSON.parse(
        (
          await harness.store.read(
            input!.payload['contentRef'] as unknown as Parameters<
              typeof harness.store.read
            >[0],
          )
        ).toString('utf8'),
      ).text as string;
      expect(notified).toContain('<kind>workflow</kind>');
      expect(notified).toContain('Workflow child "workflow/audit" finished.');
      await children.markAccepted('run-1');
      await children.markConsumed('run-1');
      expect(children.record('run-1')!.run.delivery).toEqual({
        target: 'session',
        state: 'consumed',
      });
      expect(resultRef.kind).toBe('managed-child-result');
    });
  });

  // 【補足】同一内容の admitWorkflow 再送は同じ inputRef を返し、スクリプトが違うものや
  // 同じ ID で child_agent として起動しようとするものは「different evidence」で拒否すること。
  it('replays a workflow launch identically and conflicts a divergent one', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      const first = await children.admitWorkflow(workflowParams());
      const replayed = await children.admitWorkflow(workflowParams());
      expect(replayed.inputRef).toEqual(first.inputRef);
      expect(children.record('run-1')!.run.definition).toEqual(
        WORKFLOW_DEFINITION,
      );
      await expect(
        children.admitWorkflow(
          workflowParams({ script: 'return args.x + 2;' }),
        ),
      ).rejects.toThrow('was launched with different evidence');
      // A same-id launch of the other kind conflicts on its kind, never
      // mingles the chains.
      // 同じ ID で別の kind を起動すると kind の違いで衝突し、チェーンが混ざることはない。
      await expect(children.admit(launchParams())).rejects.toThrow(
        'was launched with different evidence',
      );
    });
  });

  // 【補足】ワークフローも子エージェントと同じ requestStop / settleCancelled で
  // キャンセルでき、kind は workflow のまま配信が cancelled になること。
  it('settles a workflow chain cancelled through the same funnel verbs', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await children.admitWorkflow(workflowParams());
      await children.dispatchStarted('run-1', {
        dispatchId: 'dispatch-1',
        runtime: BINDING,
      });
      await children.requestStop('run-1');
      await children.settleCancelled('run-1', { started: false });
      expect(children.record('run-1')).toMatchObject({
        kind: 'workflow',
        stopReason: 'stop_requested',
        stopRequested: true,
      });
      expect(children.record('run-1')!.run.delivery).toEqual({
        target: 'session',
        state: 'cancelled',
      });
    });
  });

  // #13858 R3-7: the ended sentence names the kind its record carries —
  // no caller can hand it a label that contradicts the record.
  //
  // 日本語
  // #13858 R3-7: 終了を伝える文はレコードが持つ kind で名前を付ける。呼び出し側が
  // レコードと矛盾するラベルを渡せる余地はない。
  it('names an ended run by the kind its record carries', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await children.admit(launchParams());
      await children.admitWorkflow(workflowParams({ childRunId: 'run-2' }));
      for (const runId of ['run-1', 'run-2']) {
        await children.settleFailed(runId, {
          stopReason: 'quota_exceeded',
          reason: 'byte_limit',
          started: false,
        });
      }
      expect(childRunEndedText(children.record('run-1')!)).toMatch(
        /^Child agent run failed \(/,
      );
      expect(childRunEndedText(children.record('run-2')!)).toMatch(
        /^Workflow child run failed \(/,
      );
    });
  });

  // #13858 R2-10: a workflow task is real — a message to it is refused for
  // what it is, never as an unknown task.
  //
  // 日本語
  // #13858 R2-10: ワークフローのタスクは実在する。それへのメッセージは「未知のタスク」
  // としてではなく、「ワークフローはメッセージを受け取らない」という本当の理由で拒否される。
  it('refuses a message to a workflow child as a workflow task', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
      );
      await children.admitWorkflow(workflowParams({ childRunId: 'run-2' }));
      const refused = await children.sendToChild({
        taskId: children.taskIdOf('run-2'),
        text: 'hello',
        messageId: 'msg_call-9',
        continuationRunId: 'prompt:call-9',
        executionCallId: 'prompt:call-9',
        closing: false,
      });
      expect(refused).toMatchObject({ kind: 'refused' });
      expect(JSON.stringify(refused)).toContain(
        'is a workflow child, which takes no messages',
      );
    });
  });

  // 【補足】純粋関数 childResultNotificationText が kind='workflow' を文言に反映すること。
  it('renders the workflow kind in the notification', () => {
    const notification = childResultNotificationText({
      taskId: TASK_ID,
      kind: 'workflow',
      description: 'workflow/audit',
      text: '{"answer":2}',
    });
    expect(notification).toContain('<kind>workflow</kind>');
    expect(notification).toContain('Workflow child "workflow/audit" finished.');
  });
});

// 【補足】公開 API 経由の子起動（publicLaunch）のテスト群。起動時点の承認モード・モデル等を
// スナップショットとして固定し、後で設定が変わっても再送ではそのスナップショットを使う。
// HostedChildAgentSession の第 3 引数は「元プロンプトがキャンセル済みか」を判定する関数、
// 第 4 引数は「新規の公開起動が有効か」を返す関数。
describe('public child launches', () => {
  // 【補足】起動時に固定されるポリシーのスナップショット。
  // `as const` で version を 1、approvalMode を 'auto-edit' というリテラル型に固定している。
  const snapshot = {
    version: 1 as const,
    sourcePromptId: 'source-1',
    approvalMode: 'auto-edit' as const,
    approvalRevision: 3,
    modelId: 'model-1',
    modelRevision: 2,
    modelRoute: {
      authType: 'openai',
      endpointDigest: 'a'.repeat(64),
      providerPin: 'b'.repeat(64),
    },
    skillsRef: null,
  };

  // 【補足】(1) 承認モードを yolo に変えた再送でも、コミット済みのスナップショットが返る
  // （後からの権限昇格を防ぐ）、(2) 新規起動を無効化した後、既存 run の再送は通るが
  // 新しい run-2 は 'disabled' で拒否されレコードも作られない、を検証する。
  it('replays the admitted snapshot after policy changes and disabling new launches', async () => {
    const harness = await createHarness();
    await withAuthority(harness, async (authority) => {
      let enabled = true;
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
        () => false,
        () => enabled,
      );
      await children.admit(launchParams({ publicLaunch: snapshot }));
      enabled = false;
      const replay = await children.admit(
        launchParams({
          publicLaunch: {
            ...snapshot,
            approvalMode: 'yolo',
            approvalRevision: 4,
          },
        }),
      );
      expect(replay.envelope.publicLaunch).toEqual(snapshot);
      await expect(
        children.admit(
          launchParams({ childRunId: 'run-2', publicLaunch: snapshot }),
        ),
      ).rejects.toThrow('disabled');
      expect(children.record('run-2')).toBeUndefined();
    });
  });

  // 【補足】元プロンプト（sourcePromptId）単位のキャンセルを検証する:
  // 1. cancelSourcePrompt('source-1') で source-1 由来の run-1 だけ stopRequested=true、
  //    source-2 由来の run-2 は影響なし（2 回呼んでも冪等）。
  // 2. キャンセル済みの source-1 からの新規起動（run-3）は 'cancelled' で拒否。
  // 3. その後に届いた run-1 の結果は保存されるが、親を起こす入力（notify）は作らない。
  // 4. 再オープン後 stopCancelledSources() で停止状態とスナップショットが復元される。
  it('persists prompt-scoped stops, fences new launches, and retains late results without waking', async () => {
    const harness = await createHarness();
    const cancelled = new Set<string>();
    await withAuthority(harness, async (authority) => {
      const children = new HostedChildAgentSession(
        { authority, resources: harness.store },
        sessionKey,
        (id) => cancelled.has(id),
      );
      await children.admit(launchParams({ publicLaunch: snapshot }));
      await children.admit(
        launchParams({
          childRunId: 'run-2',
          executionCallId: 'call-2',
          publicLaunch: { ...snapshot, sourcePromptId: 'source-2' },
        }),
      );
      await children.dispatchStarted('run-1', {
        dispatchId: 'dispatch-1',
        runtime: BINDING,
      });
      await children.attach('run-1', 'session-child');
      await children.cancelSourcePrompt('source-1', async () => {
        cancelled.add('source-1');
      });
      await children.cancelSourcePrompt('source-1');
      expect(children.record('run-1')!.stopRequested).toBe(true);
      expect(children.record('run-2')!.stopRequested).toBe(false);
      await expect(
        children.admit(
          launchParams({ childRunId: 'run-3', publicLaunch: snapshot }),
        ),
      ).rejects.toThrow('cancelled');
      await children.settleCompleted('run-1', {
        result: Buffer.from('{"ok":true}'),
        receipt: Buffer.from('{"outcome":"settled"}'),
      });
      await children.accept('run-1', {
        notification: { description: 'late result' },
      });
      expect(children.record('run-1')!.resultRef).toBeDefined();
      expect(
        authority
          .eventsInSequenceRange(1, authority.committedSequence)
          .filter(
            (event) =>
              event.kind === 'input.accepted' &&
              event.payload['turnId'] === 'run-1:accept:notify',
          ),
      ).toEqual([]);
      expect(await children.cancelledNotification('run-1:accept:notify')).toBe(
        true,
      );
    });
    await withAuthority(
      harness,
      async (authority) => {
        const restored = new HostedChildAgentSession(
          { authority, resources: harness.store },
          sessionKey,
          (id) => cancelled.has(id),
        );
        await restored.stopCancelledSources();
        expect(restored.record('run-1')!.stopRequested).toBe(true);
        expect(await restored.publicLaunchSnapshot('run-1')).toEqual(snapshot);
        expect(restored.record('run-2')!.stopRequested).toBe(false);
      },
      { create: false },
    );
  });
});
