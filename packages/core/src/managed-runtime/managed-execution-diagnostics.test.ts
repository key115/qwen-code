// 【補足】このファイルの役割: managed-execution-diagnostics.ts（ツール呼び出しの実行診断＝
// admission / execution / delivery / capture などの「観測（observation）」を証跡として永続化する仕組み）
// の統合寄りテスト。一時ディレクトリに実際のマネージドセッション（openManagedSession）を開き、
// アシスタントメッセージの書き込み（session.sink.write）→ message.committed イベント →
// diagnosticsRef（証跡リソース参照）という流れや、managed-tool-measurements.ts の
// recordManagedToolMeasurements() との連携、セッション再オープン後の状態復元を検証する。
// 一部のテストは Java 側（managed-agent-server）と共有する契約フィクスチャ
// contracts/managed-execution-diagnostics-v1.fixtures.json を使い、言語間で同じ結果になることを確認する。
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  openManagedSession,
  type ManagedSession,
} from './managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from './managed-session-resources.js';
import { createManagedHarnessHandle } from './managed-harness-factory.js';
import { ManagedHookActivationController } from './managed-hook-activation.js';
import {
  enableManagedExecutionDiagnostics,
  getManagedExecutionDiagnostics,
  managedInvocationId,
  parseManagedExecutionEvidence,
  observeManagedToolResponse,
  type ManagedExecutionEvidence,
} from './managed-execution-diagnostics.js';
import type { ChatRecord } from '../services/chatRecordingService.js';
import { assertManagedSessionDurableRef } from './managed-session-records.js';
import type { ManagedSessionKey } from './managed-session-records.js';
import { scanManagedSessionJournal } from './managed-session-storage.js';
import {
  recordManagedToolMeasurements,
  parseManagedToolMeasurementEvidence,
} from './managed-tool-measurements.js';

// 【補足】Java 実装と共有する契約フィクスチャ。トップレベル await（ESM のモジュール評価時に
// 非同期処理を待てる機能。CommonJS / Java の static 初期化子では書けない）でファイルを読み込む。
// import.meta.url はこのテストファイル自身の URL で、相対パス解決の基準に使う。
const fixture = JSON.parse(
  await fs.readFile(
    new URL(
      './contracts/managed-execution-diagnostics-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  sessionKey: ManagedSessionKey;
  messageId: string;
  ordinal: number;
  invocationId: string;
  evidence: ManagedExecutionEvidence;
};

// 【補足】各テストで開いたセッションと一時ディレクトリを記録し、afterEach で必ず閉じて削除する
// （ファイルハンドルやロックのリークを防ぐ）。splice(0) は配列を空にしつつ中身を取り出すイディオム。
const sessions: ManagedSession[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const dir of dirs.splice(0))
    await fs.rm(dir, { recursive: true, force: true });
});

// 【補足】テスト共通のセットアップ。
// 1. 一時ディレクトリを作り、ローカルのリソースストアにダミー定義（'{}'）を publish
// 2. それを definitionRef / rootSnapshotRef としてマネージドセッションを新規作成
// 3. collect=true なら実行診断の収集を有効化
// 4. ハーネスを実行可能状態にする（ensureRunnable）
// 戻り値の record(uuid) は、テキストとツール呼び出し（functionCall。id は常に 'reused'）を含む
// アシスタントの ChatRecord を作るヘルパー。同じ functionCall id を別メッセージで使い回し、
// invocationId がメッセージ ID と序数から導出されることを確かめられるようにしている。
async function setup(
  collect = true,
  tool: { name: string; args: Record<string, unknown> } = {
    name: 'read_file',
    args: { file_path: 'a.txt' },
  },
) {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'execution-diagnostics-'),
  );
  dirs.push(dir);
  const options = {
    runtimeBaseDir: dir,
    transcriptPath: path.join(dir, 'session.jsonl'),
    sessionId: '550e8400-e29b-41d4-a716-446655440000',
    sessionKey: {
      tenantId: 't1',
      workspaceId: 'w1',
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
    },
    cwd: dir,
    version: 'hosted-harness/1',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
  };
  const resources = LocalManagedSessionResourceStore.create(options);
  const ref = await resources.publish('managed-test', Buffer.from('{}'));
  const session = await openManagedSession({
    ...options,
    create: { definitionRef: ref, rootSnapshotRef: ref, createdBy: 'test' },
  });
  sessions.push(session);
  if (collect) await enableManagedExecutionDiagnostics(session);
  await createManagedHarnessHandle(session).ensureRunnable();
  const record = (uuid: string): ChatRecord => ({
    uuid,
    parentUuid: null,
    sessionId: options.sessionId,
    timestamp: '2026-11-07T00:00:00.000Z',
    type: 'assistant',
    cwd: dir,
    version: 'hosted-harness/1',
    message: {
      role: 'model',
      parts: [
        { text: 'prefix' },
        {
          functionCall: {
            id: 'reused',
            ...tool,
          },
        },
      ],
    },
  });
  return { session, options, record };
}

describe('Managed execution diagnostics', () => {
  // 【補足】write_file 実行後のツール計測（tool.measured）記録について検証する。
  // - proposal: モデルが提案した入力（managed-tool-input）と実際の引数の関係。
  //   original=同一、modified=内容が異なる、unknown=入力リソースが読めない種類 → modelProposal に反映される
  // - 同じ計測の再記録や、キャンセル結果（status: cancelled）での記録はイベントを増やさない（冪等）
  // - resultDigest が異なる計測の再記録は矛盾として例外になる
  // - セッションを閉じて再オープンしても tool.measured は 1 件だけで、元の toolOutcomeRef が保たれる
  // - 計測記録はコマンドのレシート（committedReceipt）を作らない
  it.each(['original', 'modified', 'unknown'] as const)(
    'records executor evidence once across cancellation and reopen, with proposal provenance %s',
    async (proposal) => {
      const args = { file_path: 'a.txt', content: 'one\n' };
      const { session, record, options } = await setup(true, {
        name: 'write_file',
        args,
      });
      await session.sink.write(record('measured'));
      const authority = session.authority;
      const observation =
        getManagedExecutionDiagnostics(authority)!.observation('reused')!;
      observation.executionCallId = 'exec-1';
      const diagnosticsRef = await getManagedExecutionDiagnostics(
        authority,
      )!.publish('intent:exec-1', [observation]);
      const ref = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from(JSON.stringify({ executionCallId: 'exec-1' })),
      );
      const inputRef =
        proposal === 'unknown'
          ? ref
          : await session.resources.publish(
              'managed-tool-input',
              Buffer.from(
                JSON.stringify({
                  payloadJson: JSON.stringify({
                    toolName: 'write_file',
                    input: {
                      ...args,
                      content:
                        proposal === 'modified' ? 'one\ntwo\n' : args.content,
                    },
                  }),
                }),
              ),
            );
      await authority.appendExecutionEvent(
        {
          operation: 'recordToolIntent',
          commandId: 'exec-1',
          sessionKey: options.sessionKey,
          contentDigest: ref.digest,
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: 'intent:exec-1',
          sessionKey: options.sessionKey,
          kind: 'tool.intent',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: session.activation.activationId,
            activationId: session.activation.activationId,
            epoch: session.activation.epoch,
          },
          payload: {
            executionCallId: 'exec-1',
            batchId: 'measured',
            ordinal: 0,
            toolDefinitionRef: ref,
            argsRef: inputRef,
            outcomeSource: 'runtime',
            diagnosticsRef,
          },
        }),
        { class: 'harness', activation: session.activation },
      );
      const metadata = {
        resultDigest: 'b'.repeat(64),
        measurements: {
          protocol: 'managed-tool-measurements/1' as const,
          executionDurationMs: 0,
          executionOutcome: 'success' as const,
          file: {
            operation: 'write' as const,
            status: 'measured' as const,
            modelLinesAdded: 2,
            modelLinesRemoved: 0,
            appliedLinesAdded: 2,
            appliedLinesRemoved: 0,
          },
        },
      };
      await recordManagedToolMeasurements(session, 'exec-1', ref, metadata);
      expect(
        parseManagedToolMeasurementEvidence(
          await session.resources.read(
            assertManagedSessionDurableRef(
              authority.lastEventOfKind('tool.measured')!.payload[
                'measurementsRef'
              ],
              'measurement',
            ),
          ),
        ).modelProposal,
      ).toBe(proposal);
      const sequence = authority.committedSequence;
      await recordManagedToolMeasurements(session, 'exec-1', ref, metadata);
      const cancelled = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from(
          JSON.stringify({ executionCallId: 'exec-1', status: 'cancelled' }),
        ),
      );
      await recordManagedToolMeasurements(
        session,
        'exec-1',
        cancelled,
        metadata,
      );
      expect(authority.committedSequence).toBe(sequence);
      expect(authority.committedReceipt('exec-1')).toBeUndefined();
      await expect(
        recordManagedToolMeasurements(session, 'exec-1', ref, {
          ...metadata,
          resultDigest: 'c'.repeat(64),
        }),
      ).rejects.toThrow();
      await session.close();
      sessions.splice(sessions.indexOf(session), 1);
      const restored = await openManagedSession(options);
      sessions.push(restored);
      await recordManagedToolMeasurements(restored, 'exec-1', ref, metadata);
      await recordManagedToolMeasurements(
        restored,
        'exec-1',
        cancelled,
        metadata,
      );
      expect(
        restored.authority
          .eventsInSequenceRange(1, restored.authority.committedSequence)
          .filter((event) => event.kind === 'tool.measured'),
      ).toHaveLength(1);
      expect(
        restored.authority.lastEventOfKind('tool.measured')?.payload[
          'toolOutcomeRef'
        ],
      ).toEqual(ref);
      expect(restored.authority.committedReceipt('exec-1')).toBeUndefined();
    },
  );
  // 【補足】message.committed のジャーナル上のコンテンツダイジェストが、診断の有無で正しく決まることを検証する。
  // collect=true: ['managed-execution-commit/1', 本文ダイジェスト, 診断ダイジェスト] の SHA-256 で、
  //   本文と診断証跡をまとめて改ざん検出できるようにする（executionDiagnosticDigest と同じ導出）。
  // collect=false: 診断は付かず、ダイジェストはセッション定義のものになる。
  it.each([false, true])(
    'binds committed record digests to diagnostic evidence (collect=%s)',
    async (collect) => {
      const { session, options, record } = await setup(collect);
      const message = record('digest');
      await session.sink.write(message);
      const event = session.authority.lastEventOfKind('message.committed')!;
      const content = assertManagedSessionDurableRef(
        event.payload['contentRef'],
        'contentRef',
      );
      const diagnostics = event.payload['diagnosticsRef'];
      const expected = collect
        ? createHash('sha256')
            .update(
              JSON.stringify([
                'managed-execution-commit/1',
                content.digest,
                assertManagedSessionDurableRef(diagnostics, 'diagnosticsRef')
                  .digest,
              ]),
            )
            .digest('hex')
        : session.authority.sessionHeader.definitionRef.digest;
      const journal = scanManagedSessionJournal(
        await fs.readFile(options.transcriptPath),
        options.sessionKey,
      );
      const committed = [...journal.transactions.values()].find(
        (transaction) => transaction.receipt.commandId === 'recorder:digest',
      );
      expect(committed?.contentDigest).toBe(expected);
      expect(diagnostics !== undefined).toBe(collect);
    },
  );
  // 【補足】長いマルチバイトのファイルパスを持つ観測 90 件を publish し、証跡が 64 KiB 上限に収まるよう
  // 任意項目であるパスだけが削られ、観測そのもの（operation=read）は 1 件も省略されないことを検証する。
  // パスを削った事実は coverageReasons の 'file_path_unavailable' として記録される。
  it('keeps operation observations while trimming optional Unicode paths to the source budget', async () => {
    const { session } = await setup();
    const facts = Array.from({ length: 90 }, (_, ordinal) => ({
      ...structuredClone(fixture.evidence.observations[0]),
      ordinal,
      invocationId: managedInvocationId(
        session.authority.sessionHeader.sessionKey,
        'capacity',
        ordinal,
      ),
      assistantMessageId: 'capacity',
      functionCallId: `call-${ordinal}`,
      file: {
        operation: 'read' as const,
        path: '目录/'.repeat(300),
        cwdRelative: '.',
      },
    }));
    const ref = await getManagedExecutionDiagnostics(
      session.authority,
    )!.publish('message:capacity', facts);
    const bytes = await session.resources.read(ref);
    const evidence = parseManagedExecutionEvidence(bytes);
    expect(bytes.length).toBeLessThanOrEqual(64 * 1024);
    expect(evidence.observations).toHaveLength(90);
    expect(evidence.omittedObservationCount).toBe(0);
    expect(evidence.coverageReasons).toContain('file_path_unavailable');
    expect(
      evidence.observations.every((fact) => fact.file?.operation === 'read'),
    ).toBe(true);
  });
  // 【補足】observeManagedToolResponse() が応答から execution / delivery / capture を更新する規則を検証する。
  // 出力が切り詰められていれば delivery=partial、出力が省略されれば delivery=unavailable になるが、
  // 一度判明した execution=success は配信状態に関係なく保たれる。
  it('preserves explicit execution evidence independently of omitted delivery', () => {
    const fact = structuredClone(fixture.evidence.observations[0]);
    fact.execution = 'unknown';
    fact.delivery = 'unknown';
    fact.capture = 'unknown';
    observeManagedToolResponse(fact, {
      executionStatus: 'success',
      outputTruncated: true,
      capture: { captureStatus: 'complete' },
    });
    expect([fact.execution, fact.delivery, fact.capture]).toEqual([
      'success',
      'partial',
      'complete',
    ]);
    observeManagedToolResponse(fact, { outputOmitted: true });
    expect([fact.execution, fact.delivery]).toEqual(['success', 'unavailable']);
  });
  // 【補足】Shell ツールのようにキャプチャ情報が応答直下に平坦化（flatten）されている場合も読み取れること、
  // プレビューが切り詰められていれば delivery を complete と認定せず partial にすることを検証する。
  it('reads flattened Shell capture facts without certifying truncated delivery', () => {
    const fact = structuredClone(fixture.evidence.observations[0]);
    fact.execution = 'unknown';
    fact.capture = 'unknown';
    fact.delivery = 'pending';
    observeManagedToolResponse(fact, {
      executionStatus: 'success',
      captureStatus: 'partial',
      previewTruncated: true,
    });
    expect([fact.execution, fact.capture, fact.delivery]).toEqual([
      'success',
      'partial',
      'partial',
    ]);
  });
  // 【補足】診断収集を後から有効化したケース。収集前にコミット済みのメッセージを再書き込みしても
  // 冪等にスキップされ diagnosticsRef は付与されないこと、新しいメッセージの証跡は
  // そのメッセージから収集開始（startEventId）となり 'history_before_collection'（収集前の履歴あり）
  // が記録されることを検証する。
  it('preserves legacy committed messages when collection is enabled later', async () => {
    const { session, record } = await setup(false);
    await session.sink.write(record('legacy'));
    const before = session.authority.committedSequence;
    await enableManagedExecutionDiagnostics(session);
    await session.sink.write(record('legacy'));
    expect(session.authority.committedSequence).toBe(before);
    expect(
      session.authority.committedEvent('message:legacy')?.payload[
        'diagnosticsRef'
      ],
    ).toBeUndefined();
    await session.sink.write(record('new'));
    const latest = session.authority.committedEvent('message:new')!;
    const evidence = parseManagedExecutionEvidence(
      await session.resources.read(
        assertManagedSessionDurableRef(
          latest.payload['diagnosticsRef'],
          'diagnosticsRef',
        ),
      ),
    );
    expect(evidence.startEventId).toBe('message:new');
    expect(evidence.coverageReasons).toContain('history_before_collection');
  });
  // 【補足】Java 実装との互換性テスト。
  // - managedInvocationId() が共有フィクスチャと同じ ID を導出すること（UTF-8 での SHA-256）
  // - フィクスチャの証跡がそのままパースできること
  // - 未知のキー（credential など）を含む証跡は拒否されること（閉じた契約 = closed contract）
  // - '../' を含む安全でないパスは拒否されること（パストラバーサル対策）
  it('shares UTF-8 invocation identity and a closed leaf contract with Java', () => {
    expect(
      managedInvocationId(
        fixture.sessionKey,
        fixture.messageId,
        fixture.ordinal,
      ),
    ).toBe(fixture.invocationId);
    expect(
      parseManagedExecutionEvidence(
        Buffer.from(JSON.stringify(fixture.evidence)),
      ),
    ).toEqual(fixture.evidence);
    expect(() =>
      parseManagedExecutionEvidence(
        Buffer.from(
          JSON.stringify({ ...fixture.evidence, credential: 'private' }),
        ),
      ),
    ).toThrow();
    const invalid = structuredClone(fixture.evidence);
    invalid.observations[0].file!.path = '../private';
    expect(() =>
      parseManagedExecutionEvidence(Buffer.from(JSON.stringify(invalid))),
    ).toThrow();
  });

  // 【補足】同じ functionCall id（'reused'）でもメッセージが違えば invocationId は別になること、
  // 同じ収集エポック（epochId）を共有すること、同一メッセージの再書き込みは冪等であること、
  // 一度コミットしたメッセージの内容（ツール名）を変えて再書き込みすると拒否される
  // （リプレイ証跡が凍結されている）ことを検証する。
  it('counts occurrences by function-call ordinal and freezes replay evidence', async () => {
    const { session, record } = await setup();
    await session.sink.write(record('first'));
    const sequence = session.authority.committedSequence;
    await session.sink.write(record('first'));
    expect(session.authority.committedSequence).toBe(sequence);
    await session.sink.write(record('second'));
    const events = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter((event) => event.kind === 'message.committed');
    const bodies = await Promise.all(
      events.map(async (event) =>
        parseManagedExecutionEvidence(
          await session.resources.read(
            assertManagedSessionDurableRef(
              event.payload['diagnosticsRef'],
              'diagnosticsRef',
            ),
          ),
        ),
      ),
    );
    expect(bodies[0].observations[0].ordinal).toBe(0);
    expect(bodies[0].observations[0].invocationId).not.toBe(
      bodies[1].observations[0].invocationId,
    );
    expect(bodies[0].epochId).toBe(bodies[1].epochId);
    const changed = record('first');
    changed.message!.parts![1].functionCall!.name = 'edit';
    await expect(session.sink.write(changed)).rejects.toThrow();
  });

  // 【補足】セッションを閉じて再オープンし、診断を再有効化したときに、ジャーナルから
  // 収集エポック（epochId）・収集開始イベント（startEventId）・functionCall id とメッセージの対応が
  // 復元されることを検証する（プロセス再起動後も証跡の連続性が保たれる）。
  it('restores the collection epoch and request association after reopening', async () => {
    const { session, options, record } = await setup();
    await session.sink.write(record('first'));
    const old = session.authority.lastEventOfKind('message.committed')!;
    const before = parseManagedExecutionEvidence(
      await session.resources.read(
        assertManagedSessionDurableRef(
          old.payload['diagnosticsRef'],
          'diagnosticsRef',
        ),
      ),
    );
    await session.close();
    sessions.splice(sessions.indexOf(session), 1);
    const restored = await openManagedSession(options);
    sessions.push(restored);
    await enableManagedExecutionDiagnostics(restored);
    expect(
      getManagedExecutionDiagnostics(restored.authority)?.observation('reused')
        ?.assistantMessageId,
    ).toBe('first');
    await restored.sink.write(record('second'));
    const latest = restored.authority.lastEventOfKind('message.committed')!;
    const after = parseManagedExecutionEvidence(
      await restored.resources.read(
        assertManagedSessionDurableRef(
          latest.payload['diagnosticsRef'],
          'diagnosticsRef',
        ),
      ),
    );
    expect(after.epochId).toBe(before.epochId);
    expect(after.startEventId).toBe(before.startEventId);
  });

  // 【補足】フック制御付きのターン（ManagedHookActivationController.runTurn）でモデルの最終出力を
  // finish() でアトミックにコミットした場合も diagnosticsRef が付与されること、
  // 直前のイベントが model.attempt であること、finish() を 2 回呼んでもメッセージは 1 件だけ
  // （冪等）であることを検証する。
  it('attaches the same source contract to atomic final model output', async () => {
    const { session, record } = await setup();
    await new ManagedHookActivationController(session).runTurn(
      'turn-1',
      async (scope) => {
        const finish = await scope.beginMainAttempt('model');
        await finish(true, [], record('final'));
        await finish(true, [], record('final'));
      },
    );
    const events = session.authority.eventsInSequenceRange(
      1,
      session.authority.committedSequence,
    );
    const final = events.find((event) => event.eventId === 'message:final')!;
    expect(final.payload['diagnosticsRef']).toBeDefined();
    expect(
      events.find((event) => event.sequence === final.sequence - 1)?.kind,
    ).toBe('model.attempt');
    expect(
      events.filter((event) => event.eventId === 'message:final'),
    ).toHaveLength(1);
  });
});
