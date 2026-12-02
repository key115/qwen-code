/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  hookPin,
  settleTimeoutMs,
  state,
  store,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { expect, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { oweHostedTurnCleanup } from './hosted-turn-cleanup.js';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { HostedHookSession } from './hosted-hook-session.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { HostedMonitorSession } from './hosted-monitor-session.js';
import { HostedAutomationSession } from './hosted-automation-session.js';
import type { HostedMonitorWakeScheduler } from './hosted-monitor-wake.js';

// 【補足】このファイルの役割: Hosted ハーネスセッションの「起床（wake）」系テストで共有するテスト補助。
// 起床とは、ユーザーのプロンプト以外の契機（自動化スケジュールの発火、モニターの通知、ループ等）でセッションに
// 入力が投入され、ウェイクポンプ（HostedMonitorWakeScheduler.pump）がターンを起動すること。
// 主な部品:
//   - prewrite*Session: サーバー起動前に、ローカルの Session Store（JSONL ジャーナル＋リソースストア）へ
//     「クラッシュ直後の状態」等を直接書き込んでおく。テストはその後サーバーで load して回復動作を検証する
//   - mockBrokerBroker / mockRepairBroker: 外部ワークスペース（Broker）のモック
//   - holdWakePass / stillWaiting: ウェイク処理を特定地点で一時停止させ、競合（レース）を再現する仕組み
//   - capturedWakeSession / recoveryFileSession: サーバー内部のセッション状態の取得と、回復テスト用のセッション準備
// 利用元: hosted-harness-session.test.ts、automation / cancellation / scheduled-wakes / wake-aftermath /
// wake-reconcile / runtime-cleanup / text-recovery 等の *.test.ts。

// 【補足】自動化スケジュールの ID・発火スロット（occurrenceKey）・定義の固定値。
const AUTOMATION_ID = `asch_${'1'.repeat(32)}`;

const AUTOMATION_SLOT = 'schedule:2026-03-08T07:00:00Z';

const automationDefinition = {
  goal: 'Nightly build',
  cron: '0 2 * * *',
  timezone: 'Asia/Shanghai',
  prompt: 'Run the build.',
};

// 【補足】自動化の発火（fire_run）リクエスト本文を作る。引数で定義リビジョン・発火スロット・契機を変えられる。
const fireBody = (
  definitionRevision = 1,
  occurrenceKey = AUTOMATION_SLOT,
  trigger = 'scheduled',
) => ({
  kind: 'fire_run',
  scheduleId: AUTOMATION_ID,
  definitionRevision,
  occurrenceKey,
  trigger,
  firedAt: Date.parse('2026-03-08T07:00:05Z'),
});

// 【補足】自動化が 1 回発火済み（入力がコミット済みでまだターンが動いていない）のセッションを事前作成する。
// 手順: 承認モードを yolo に設定 → openManagedSession でセッション作成（定義・ルートをリソースとして公開）→
// HostedAutomationSession で定義（define）と発火（fire）→ cancel 指定時は実行の取り消しを要求 → close。
// 戻り値は発火で投入された入力 ID（inputId）。finally で close の失敗は無視する（後片付け目的）。
async function prewriteAutomationSession(
  toolProfile?: string,
  captureBytes?: number,
  cancel = false,
): Promise<string> {
  state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 0 });
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };
  const journalStore = new LocalJsonlManagedSessionJournalStore({
    runtimeBaseDir: state.root,
    sessionId: SESSION_ID,
    transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
  });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: state.root,
    sessionKey: key,
  });
  const managed = await openManagedSession({
    runtimeBaseDir: state.root,
    transcriptPath: '',
    sessionId: SESSION_ID,
    sessionKey: key,
    cwd: state.root,
    version: 'hosted-harness/1',
    workerId: BOOT_ID,
    activationLeaseDurationMs: 60_000,
    journalStore,
    resourceStore: resources,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({
            engine: 'managed',
            sessionId: SESSION_ID,
            ...(toolProfile === undefined ? {} : { toolProfile }),
            ...(captureBytes === undefined ? {} : { captureBytes }),
          }),
        ),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from(JSON.stringify({ cwd: state.root })),
      ),
      createdBy: 'hosted-harness',
    },
  });
  try {
    const automations = new HostedAutomationSession(
      {
        authority: managed.authority,
        resources: managed.resources,
        sink: managed.sink,
      },
      key,
    );
    await automations.define({
      scheduleId: AUTOMATION_ID,
      operationId: randomUUID(),
      definition: automationDefinition,
    });
    const fired = await automations.fire({
      scheduleId: AUTOMATION_ID,
      definitionRevision: 1,
      occurrenceKey: AUTOMATION_SLOT,
      trigger: 'scheduled',
      firedAt: Date.parse('2026-03-08T07:00:05Z'),
    });
    if (cancel) await automations.requestCancel(fired.run!.automationRunId);
    return fired.inputId;
  } finally {
    await managed.close().catch(() => undefined);
  }
}

// A prewrite whose automation turn ran and ended with the writer's crash:
// the journal carries the committed input, the transcript carries the
// turn attempt, and the hook pin keeps a bare load from refusing the
// crash the way a parked prompt would refuse it without one.
// 自動化ターンが実行され、書き込み者のクラッシュで終わった状態の事前書き込み: ジャーナルにはコミット済みの入力、
// トランスクリプトにはターンの試行が残る。フック pin があるので、pin の無いパーキングされたプロンプトなら
// クラッシュを理由に拒否されるような場面でも、単純な load が拒否されない。
async function prewriteAutomationCrashedTurnSession(
  cancel = false,
): Promise<string> {
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };
  const journalStore = new LocalJsonlManagedSessionJournalStore({
    runtimeBaseDir: state.root,
    sessionId: SESSION_ID,
    transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
  });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: state.root,
    sessionKey: key,
  });
  const managed = await openManagedSession({
    runtimeBaseDir: state.root,
    transcriptPath: '',
    sessionId: SESSION_ID,
    sessionKey: key,
    cwd: state.root,
    version: 'hosted-harness/1',
    workerId: BOOT_ID,
    activationLeaseDurationMs: 60_000,
    journalStore,
    resourceStore: resources,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({
            engine: 'managed',
            sessionId: SESSION_ID,
            toolProfile: 'hosted-workspace-shell/1',
            hookCatalog: hookPin,
          }),
        ),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from(JSON.stringify({ cwd: state.root })),
      ),
      createdBy: 'hosted-harness',
    },
  });
  try {
    const automations = new HostedAutomationSession(
      {
        authority: managed.authority,
        resources: managed.resources,
        sink: managed.sink,
      },
      key,
    );
    await automations.define({
      scheduleId: AUTOMATION_ID,
      operationId: randomUUID(),
      definition: automationDefinition,
    });
    const fired = await automations.fire({
      scheduleId: AUTOMATION_ID,
      definitionRevision: 1,
      occurrenceKey: AUTOMATION_SLOT,
      trigger: 'scheduled',
      firedAt: Date.parse('2026-03-08T07:00:05Z'),
    });
    // The attempt the writer itself sealed: the turn ran here and died.
    // 書き込み者自身が封印した試行: ターンはここで実行され、そして死んだ。
    // 【補足】このターン（daemonPromptId = inputId）の user 記録だけをトランスクリプトに書き、応答が無い状態を作る。
    await managed.sink.write({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: new Date().toISOString(),
      type: 'user',
      cwd: state.root,
      version: 'hosted-harness/1',
      daemonPromptId: fired.inputId,
      message: { role: 'user', parts: [{ text: 'queued' }] },
    } as never);
    if (cancel) await automations.requestCancel(fired.run!.automationRunId);
    return fired.inputId;
  } finally {
    await managed.close().catch(() => undefined);
  }
}

// A prewrite whose automation wake turn crashed inside its Runtime call:
// exactly what a Harness kill mid-execution leaves durable — the
// committed input, the turn's user record, the dispatch's tool.intent,
// and an await_runtime checkpoint pinning this turn. 'run_shell_command'
// parks a Shell call instead: the hooks/MCP-defined Session of this
// fixture deterministically declines its Broker identity.
// 自動化の起床ターンが Runtime 呼び出しの途中でクラッシュした状態の事前書き込み。実行中にハーネスが kill された
// ときに永続化されて残るものとまったく同じ: コミット済みの入力、ターンの user 記録、ディスパッチの tool.intent、
// そしてこのターンを固定する await_runtime チェックポイント。'run_shell_command' を指定すると代わりに Shell 呼び出しを
// パーキングさせる: このフィクスチャのフック／MCP 定義付きセッションは、その Broker 識別を決定的に辞退する。
// 【補足】withOlderLoopInput=true なら、ジャーナル順では先だが期限前（notBefore が 1 時間後）のループ入力も追加し、
// 回復処理がそれではなくクラッシュした自動化入力を対象にすることを検証できるようにする。
async function prewriteAutomationParkedWakeSession(
  tooling: 'read_file' | 'run_shell_command' = 'read_file',
  withOlderLoopInput = false,
): Promise<string> {
  state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 0 });
  const shellArg = tooling === 'run_shell_command';
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };
  const journalStore = new LocalJsonlManagedSessionJournalStore({
    runtimeBaseDir: state.root,
    sessionId: SESSION_ID,
    transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
  });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: state.root,
    sessionKey: key,
  });
  const managed = await openManagedSession({
    runtimeBaseDir: state.root,
    transcriptPath: '',
    sessionId: SESSION_ID,
    sessionKey: key,
    cwd: state.root,
    version: 'hosted-harness/1',
    workerId: BOOT_ID,
    activationLeaseDurationMs: 60_000,
    journalStore,
    resourceStore: resources,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({
            engine: 'managed',
            sessionId: SESSION_ID,
            toolProfile: 'hosted-workspace-shell/1',
            hookCatalog: hookPin,
          }),
        ),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from(JSON.stringify({ cwd: state.root })),
      ),
      createdBy: 'hosted-harness',
    },
  });
  try {
    // The baseline goes down first: with any continuation content but
    // no checkpoint the authority restores blocked (missing_checkpoint),
    // so the turn's before_model lands before the automation records.
    // ベースライン（初期チェックポイント）を最初に書く: 継続内容があるのにチェックポイントが無いと、Authority は
    // blocked（missing_checkpoint）として復元してしまう。そのためターンの before_model を自動化の記録より前に置く。
    const handle = createManagedHarnessHandle(managed);
    await handle.ensureRunnable();
    if (withOlderLoopInput) {
      // An older, not-yet-due loop wakeup: first by journal order but never
      // attempted. Recovery must target the crashed automation below, not
      // this skipped input.
      // まだ期限の来ていない古いループのウェイクアップ: ジャーナル順では先頭だが一度も試行されていない。
      // 回復は、このスキップされる入力ではなく、下でクラッシュさせる自動化を対象にしなければならない。
      await managed.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: 'loop-older-1',
          sessionKey: key,
          contentDigest: 'b'.repeat(64),
        },
        {
          inputId: 'loop:older-1',
          turnId: 'loop:older-1',
          source: 'loop',
          contentRef: await managed.resources.publish(
            'managed-input',
            Buffer.from(JSON.stringify({ text: '/loop tick' }), 'utf8'),
          ),
          admissionRef: await managed.resources.publish(
            'managed-admission',
            Buffer.from('{}', 'utf8'),
          ),
          deadline: null,
          wakeReason: 'input',
          notBefore: Date.now() + 3_600_000,
        },
      );
    }
    const automations = new HostedAutomationSession(
      {
        authority: managed.authority,
        resources: managed.resources,
        sink: managed.sink,
      },
      key,
    );
    await automations.define({
      scheduleId: AUTOMATION_ID,
      operationId: randomUUID(),
      definition: automationDefinition,
    });
    const fired = await automations.fire({
      scheduleId: AUTOMATION_ID,
      definitionRevision: 1,
      occurrenceKey: AUTOMATION_SLOT,
      trigger: 'scheduled',
      firedAt: Date.parse('2026-03-08T07:00:05Z'),
    });
    const inputId = fired.inputId;
    // The attempt the owner died inside: prompt, intent, checkpoint —
    // and the assistant's functionCall the checkpoint's item names.
    // 所有者が内部で死んだ試行: プロンプト、意図（intent）、チェックポイント、そしてチェックポイントの項目が
    // 指し示すアシスタントの functionCall を書き込む。
    // 【補足】順序: user 記録 → assistant 記録（functionCall fc-wake-1）→ 引数とツール定義をリソースに公開 →
    // tool.intent 実行イベントを追記 → commitAwaitRuntimeBatch で await_runtime チェックポイントをコミット。
    const userRecord = {
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: new Date().toISOString(),
      type: 'user',
      cwd: state.root,
      version: 'hosted-harness/1',
      daemonPromptId: inputId,
      message: { role: 'user', parts: [{ text: 'queued' }] },
    };
    await managed.sink.write(userRecord as never);
    const callName = shellArg ? 'run_shell_command' : 'read_file';
    await managed.sink.write({
      uuid: 'msg-wake-1',
      parentUuid: userRecord.uuid,
      sessionId: SESSION_ID,
      timestamp: new Date().toISOString(),
      type: 'assistant',
      cwd: state.root,
      version: 'hosted-harness/1',
      daemonPromptId: inputId,
      message: {
        role: 'model',
        parts: [
          {
            functionCall: { id: 'fc-wake-1', name: callName, args: {} },
          },
        ],
      },
    } as never);
    const argsRef = await resources.publish(
      shellArg ? 'managed-tool-args' : 'managed-tool-input',
      Buffer.from(
        shellArg
          ? JSON.stringify({ command: 'cat a.txt' })
          : JSON.stringify({
              harnessSessionId: SESSION_ID,
              runtimeSessionId: 'rt-wake-1',
            }),
      ),
    );
    const toolDefinitionRef = await resources.publish(
      'managed-tool-definition',
      Buffer.from('{}'),
    );
    await managed.authority.appendExecutionEvent(
      {
        operation: 'recordToolIntent',
        commandId: `intent:${inputId}`,
        sessionKey: key,
        contentDigest: 'b'.repeat(64),
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: `intent:${inputId}`,
        sessionKey: key,
        kind: 'tool.intent',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: managed.activation.activationId,
          ...managed.activation,
        },
        payload: {
          executionCallId: 'ex-wake-1',
          batchId: 'batch-wake-1',
          ordinal: 0,
          toolDefinitionRef,
          argsRef,
          outcomeSource: 'runtime',
        },
      }),
      { class: 'harness', activation: managed.activation },
    );
    await handle.commitAwaitRuntimeBatch(
      [
        {
          functionCallId: 'fc-wake-1',
          toolName: shellArg ? 'run_shell_command' : 'read_file',
          executionCallId: 'ex-wake-1',
          invocationBindingId: 'bind-wake-1',
          capabilityVersion: 'cap-1',
          policyVersion: 'pol-1',
          mediaVersion: null,
          modelMessageId: 'msg-wake-1',
          partIndex: 0,
          ordinal: 0,
          inputDigest: 'c'.repeat(64),
          progressCursor: null,
          attemptId: 'att-wake-1',
          routeRef: await resources.publish(
            'managed-route',
            Buffer.from('{"model":"qwen3-coder-plus"}'),
          ),
        },
      ],
      { turnId: inputId, promptId: inputId },
    );
    return inputId;
  } finally {
    await managed.close().catch(() => undefined);
  }
}

// The Broker answers each status poll once in the order given: TypeError
// entries throw, then {@link mockRepairBroker.unlatch} lets the rest
// play out, so a wedge and its recovery share one fixture run. Statuses
// on the cold surface (`acquire` never called) answer 404 — the old
// tails — while recorded calls keep `acquire`/`status`/`release` order.
// Broker は状態ポーリングに、与えられた順で 1 回ずつ応答する: TypeError の項目は例外を投げ、その後
// {@link mockRepairBroker.unlatch} で残りを流すので、行き詰まり（wedge）とその回復を 1 回のフィクスチャ実行で扱える。
// コールド面（`acquire` が呼ばれていない）での状態問い合わせは 404 を返す（古い残骸）。記録された呼び出しは
// `acquire`/`status`/`release` の順序を保持する。
// 【補足】戻り値 repair の使い方: script に返したい状態を積み、latched（閉鎖中）の間は status が 503 相当の
// TypeError で失敗し続ける。unlatch() で開放すると script を先頭から返し、尽きたら settled を返す。
// order で呼び出し順を検証できる。
// 【注意: 実装との差異】英語コメントの「TypeError の項目」は script の要素ではなく、latched フラグで表現されている
// （script に積めるのは running / settled のみ）。
function mockRepairBroker() {
  mockBrokerBroker();
  const repair = {
    script: [] as Array<{ state: 'running' } | { state: 'settled' }>,
    latched: true,
    order: [] as string[],
    unlatch: () => {
      repair.latched = false;
    },
  };
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      repair.order.push('acquire');
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(() => {
    repair.order.push('status');
    if (!repair.order.includes('acquire')) {
      return Promise.reject(
        new HostedWorkspaceBrokerRejection(404, 'runtime_session_not_found'),
      );
    }
    if (repair.latched) {
      return Promise.reject(
        new TypeError('Runtime Broker status lost to a 503'),
      );
    }
    const next = repair.script.shift() ?? { state: 'settled' as const };
    return Promise.resolve(next as never);
  });
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockImplementation(
    () => {
      repair.order.push('release');
      return Promise.resolve();
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
  return repair;
}

// #14538: a wake pump pass holds no turn slot while it reads, projects
// and classifies a crashed input, so the reconcile route's repair waits
// the pass out instead of consuming the input under it. The holds below
// find the pass by its stack, never by a line number.
// #14538: ウェイクポンプの 1 回の処理（pass）は、クラッシュした入力を読み、投影（project）し、分類する間ターンの枠を
// 保持しない。そのため reconcile ルートの修復は、その下で入力を消費してしまうのではなく、処理が終わるのを待つ。
// 下の一時停止（hold）は、行番号ではなくスタックトレースによってその処理を見つける。
// 【補足】スタックトレースを最大 80 フレームまで取得して文字列で返す（Error.stackTraceLimit を一時的に引き上げる）。
function wakePassStack(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 80;
  const stack = new Error('wake pass').stack ?? '';
  Error.stackTraceLimit = limit;
  return stack;
}

// 【補足】ウェイク処理を指定地点で 1 回だけ一時停止させる。
//   - 'input read': ウェイクポンプ（HostedMonitorWakeScheduler.pump）がリソースストアから 'managed-input' を読む時
//   - 'transcript projection': hosted-monitor-wake-turn.ts がトランスクリプトを投影（project）する時
// 該当メソッドを prototype ごとスパイし、呼び出し元のスタックで対象を判定して、open() が呼ばれるまで await で止める。
// 元のメソッドは事前に退避し、read.call(this, ...) で本来の処理を呼ぶ。held() で停止中かを確認できる。
// `let open!: () => void` の `!` は「後で必ず代入される」ことをコンパイラに伝える明確な代入アサーション。
function holdWakePass(
  at: 'input read' | 'transcript projection',
  when: () => boolean = () => true,
): { held: () => boolean; open: () => void } {
  let held = false;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  if (at === 'input read') {
    const read = LocalManagedSessionResourceStore.prototype.read;
    vi.spyOn(
      LocalManagedSessionResourceStore.prototype,
      'read',
    ).mockImplementation(async function (
      this: LocalManagedSessionResourceStore,
      ref,
    ) {
      if (
        !held &&
        ref.kind === 'managed-input' &&
        when() &&
        wakePassStack().includes('HostedMonitorWakeScheduler.pump')
      ) {
        held = true;
        await opened;
      }
      return read.call(this, ref);
    });
  } else {
    const project = ManagedSessionRecordSink.prototype.project;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'project').mockImplementation(
      async function (this: ManagedSessionRecordSink, through?: number) {
        if (
          !held &&
          when() &&
          wakePassStack().includes('hosted-monitor-wake-turn.ts')
        ) {
          held = true;
          await opened;
        }
        return project.call(this, through);
      },
    );
  }
  return { held: () => held, open };
}

// Resolves 'waiting' unless `answer` lands first: the route cannot
// answer while the pass it waits for is held, so this only ever gives a
// route that skips the wait the time to show it.
// `answer` が先に解決しない限り 'waiting' で解決する: ルートは待っている処理が一時停止中の間は応答できないので、
// これは「待ちを飛ばしてしまうルート」にそれを露呈する時間を与えるだけのもの。
// 【補足】Promise.race で応答と 500ms タイマーを競わせる。'answered' が返れば、待つべきルートが待たずに応答した（不具合）。
const stillWaiting = (answer: Promise<unknown>) =>
  Promise.race([
    answer.then(() => 'answered'),
    new Promise((resolve) => setTimeout(() => resolve('waiting'), 500)),
  ]);

const MONITOR_BINDING = { runtimeBindingId: 'binding-1', generation: '1' };

// 【補足】モニター（`tail -f build.log` のような常駐監視コマンド）の通知入力が未試行のまま残っているセッションを
// 事前作成する。先にハーネスのプロンプト入力（prompt-1）を投入してウェイクポンプを塞いでおき、その後モニターを
// admit → dispatchStarted → attach → observe（1 行受信で通知入力を投入）する。戻り値は通知のターン ID。
async function prewriteMonitorSession(): Promise<string> {
  const key = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };
  const journalStore = new LocalJsonlManagedSessionJournalStore({
    runtimeBaseDir: state.root,
    sessionId: SESSION_ID,
    transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
  });
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: state.root,
    sessionKey: key,
  });
  const managed = await openManagedSession({
    runtimeBaseDir: state.root,
    transcriptPath: '',
    sessionId: SESSION_ID,
    sessionKey: key,
    cwd: state.root,
    version: 'hosted-harness/1',
    workerId: BOOT_ID,
    activationLeaseDurationMs: 60_000,
    journalStore,
    resourceStore: resources,
    create: {
      definitionRef: await resources.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({
            engine: 'managed',
            sessionId: SESSION_ID,
            toolProfile: 'hosted-workspace-shell/1',
            hookCatalog: hookPin,
          }),
        ),
      ),
      rootSnapshotRef: await resources.publish(
        'managed-root',
        Buffer.from(JSON.stringify({ cwd: state.root })),
      ),
      createdBy: 'hosted-harness',
    },
  });
  const turnId = 'monitor-1:notify:1';
  try {
    // A parked harness prompt keeps the wake pump blocked without asking
    // the close path to care: only DELETE's own settle may speak for an
    // unattempted monitor notification.
    // パーキングされたハーネスのプロンプトがウェイクポンプを塞いだままにするが、close 経路にはそれを気にさせない:
    // 未試行のモニター通知について代弁できるのは、DELETE 自身の決着処理だけ。
    await managed.authority.submitInput(
      {
        operation: 'submitInput',
        commandId: 'prompt-1',
        sessionKey: key,
        contentDigest: 'a'.repeat(64),
      },
      {
        inputId: 'prompt-1',
        turnId: 'prompt-1',
        source: 'hosted-harness',
        contentRef: await managed.resources.publish(
          'managed-input',
          Buffer.from('[{"type":"text","text":"hi"}]', 'utf8'),
        ),
        admissionRef: await managed.resources.publish(
          'managed-admission',
          Buffer.from('{}', 'utf8'),
        ),
        deadline: null,
        wakeReason: 'input',
      },
    );
    const monitors = new HostedMonitorSession(
      { authority: managed.authority, resources: managed.resources },
      key,
    );
    await monitors.admit({
      monitorId: 'monitor-1',
      ownerScopeId: key.sessionId,
      executionCallId: 'call-1',
      args: { command: 'tail -f build.log' },
      maxEvents: 100,
      idleTimeoutMs: 60_000,
      debounceMs: 1_000,
    });
    await monitors.dispatchStarted('monitor-1', MONITOR_BINDING);
    await monitors.attach('monitor-1', MONITOR_BINDING, { watch: 'started' });
    await monitors.observe(
      'monitor-1',
      { lines: ['one'] },
      {
        input: {
          inputId: turnId,
          turnId,
          source: 'monitor',
          contentRef: await managed.resources.publish(
            'managed-input',
            Buffer.from('{"text":"<task-notification />"}', 'utf8'),
          ),
          admissionRef: await managed.resources.publish(
            'managed-admission',
            Buffer.from('{}', 'utf8'),
          ),
          deadline: null,
          wakeReason: 'input',
        },
      },
    );
  } finally {
    await managed.close().catch(() => undefined);
  }
  return turnId;
}

// 【補足】Broker の基本モック。warm / release は成功、acquire は runtime 束縛情報を設定、
// hookControl は 'hook-catalog' 要求に Notification / SessionEnd / SessionDelete のフック一覧（fail closed）を返し、
// それ以外のフック実行要求には成功（additionalContext: 'checked'）を返す。
function mockBrokerBroker() {
  vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
    async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    },
  );
  vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
  vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
    async (operation) => {
      if (operation.kind === 'hook-catalog')
        return {
          operationId: operation.operationId,
          state: 'settled' as const,
          catalog: {
            ...hookPin,
            hooks: [
              HookEventName.Notification,
              HookEventName.SessionEnd,
              HookEventName.SessionDelete,
            ].map((eventName) => ({
              hookId: eventName,
              eventName,
              sequential: false,
              async: false,
              failClosed: true,
              onceKey: null,
              config: { type: 'command' as const },
            })),
            ...operation.pin,
          },
        };
      return {
        operationId: operation.operationId,
        state: 'settled' as const,
        result: {
          success: true,
          outcome: 'success' as const,
          duration: 0,
          output: { hookSpecificOutput: { additionalContext: 'checked' } },
        },
      };
    },
  );
}

// 【補足】テスト用の依存注入（wakeDeps）が最後に捕捉したセッションの内部状態を、必要なフィールドだけの型に
// キャストして返す。テストが managed（Session Store ハンドル）や blocked フラグ、Runtime リース状況などを直接検査するため。
function capturedWakeSession() {
  return (
    wakeDeps.last as {
      session: {
        managed: Awaited<ReturnType<typeof openManagedSession>>;
        admissions: Map<string, { digest: string; lastEventId: number }>;
        runtimeLeaseHeld?: { promptId: string; runtimeSessionId: string };
        runtimeLeaseOwedByTerminalRoute?: boolean;
        blocked: boolean;
        cleanupBlocked?: boolean;
        hooks?: HostedHookSession;
        cleanupRetry?: Promise<void>;
        heldRuntimeTurns: Set<string>;
        shell?: {
          monitorLoops?: Map<
            string,
            {
              prepareLifecycle: () => void;
              stop: (
                settle?: 'stop_requested' | 'runtime_lost',
              ) => Promise<void>;
            }
          >;
        };
        hooksBusy?: boolean;
        recoveredTurn?: string;
        mcpClosing?: boolean;
        monitorWake?: HostedMonitorWakeScheduler;
      };
    }
  ).session;
}

// 【補足】回復テスト用に yolo 承認モードのセッションを作成し、操作用のクロージャ群を返す:
//   - authorize: クライアント ID 付きの契約ヘッダーを付与 / submit: プロンプト投入（deadlineMs 指定可）
//   - status: 状態取得 / idle: 実行中プロンプトが無くなるまで待つ / resident: サーバー内部のセッション状態
//   - owe: 指定ターンの Runtime 後片付け義務（hosted.cleanup）を oweHostedTurnCleanup で記録する
async function recoveryFileSession(toolProfile = 'hosted-workspace-files/1') {
  mockBrokerBroker();
  const server = await app(true);
  const created = await headers(supertest(server).post('/session'))
    .send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile,
      approvalMode: 'yolo',
    })
    .expect(200);
  const authorize = (request: supertest.Test) =>
    headers(request).set('X-Qwen-Client-Id', created.body.clientId);
  const prompt = [{ type: 'text', text: 'original' }];
  const submit = (deadlineMs?: number) =>
    authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        ...(deadlineMs ? { deadlineMs } : {}),
      })
      .expect(202);
  const status = () =>
    authorize(supertest(server).get(`/session/${SESSION_ID}/status`)).expect(
      200,
    );
  const idle = () =>
    vi.waitFor(
      async () => expect((await status()).body.hasActivePrompt).toBe(false),
      { timeout: settleTimeoutMs() },
    );
  const resident = capturedWakeSession();
  const owe = async (promptId = PROMPT_ID) => {
    const broker = new HostedWorkspaceBroker(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      resident.managed.authority.sessionHeader.sessionKey,
      hostedRuntimeSessionId(promptId),
    );
    broker.runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
    await oweHostedTurnCleanup(resident.managed, promptId, broker);
  };
  return { server, authorize, submit, status, idle, resident, owe };
}

export {
  AUTOMATION_ID,
  AUTOMATION_SLOT,
  automationDefinition,
  capturedWakeSession,
  fireBody,
  holdWakePass,
  mockBrokerBroker,
  mockRepairBroker,
  prewriteAutomationCrashedTurnSession,
  prewriteAutomationParkedWakeSession,
  prewriteAutomationSession,
  prewriteMonitorSession,
  recoveryFileSession,
  stillWaiting,
};
