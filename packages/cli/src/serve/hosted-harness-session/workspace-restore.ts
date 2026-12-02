/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークスペース（workspace）プロファイルのホスト型セッションを
// コールド（別プロセス/再起動後）でロードするときの「復元検証」と「シェル受領（Shell receipt）の回復」。
// - verifyWorkspaceRestore(): ジャーナルが参照する永続リソースをすべて読み、型ごとに中身を解析して
//   入れ子の参照まで辿り、ツール結果マニフェストの内容ハッシュや公開（publication）受領を検証する。
//   未対応のドメインやレイアウトがあれば例外で復元を拒否する（壊れた状態で再開しないため）。
// - attributeShellReceipts() / recoverShellReceipts(): 永続化済みのシェル実行受領を、それを実行した
//   ターンに帰属させ、欠けた履歴の書き戻し・チェックポイントの await_runtime 解決・Broker への ACK を行う。
// 呼び出し元: packages/cli/src/serve/hosted-harness-session/session-open.ts（セッションオープン時）、
//             hosted-harness-session.ts（attributeShellReceipts を再エクスポート）。
import type { Part } from '@google/genai';
import {
  HOSTED_RECOVERY_RESOURCE_KINDS,
  hostedRecoveryReferences,
  parseHostedRecoveryResource,
} from '@qwen-code/qwen-code-core/managed-runtime/hosted-recovery-records.js';
import {
  collectNestedResourceRefs,
  HTTP_MANAGED_SESSION_STORE_CONTRACT,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { readHarnessCheckpoint } from '@qwen-code/qwen-code-core/managed-runtime/managed-checkpoint-history.js';
import {
  isChildSessionRun,
  parseChildRun,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-child-run-record.js';
import { parseMonitorRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { parseMcpConfiguration } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-record.js';
import { MANAGED_MESSAGE_KIND } from '@qwen-code/qwen-code-core/managed-runtime/managed-message-chunks.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  type ManagedSessionDurableRef,
  managedSessionDurableRefsEqual,
  type ManagedSessionEvent,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  isToolResultManifestChainLink,
  MANAGED_TOOL_RESULT_LIMITS,
  parseToolResultEnvelope,
  parseToolResultManifestBytes,
  type ToolResultManifest,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import {
  type DurableToolResultResourceStore,
  ResourceToolResultSegmentStore,
} from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { writeStderrLineSafe } from '../../utils/stdioHelpers.js';
import {
  parseHostedAgentDefinition,
  readHostedAgentInstructions,
} from '../hosted-agent-definition.js';
import { parseHostedFileHistoryState } from '../hosted-file-history-protocol.js';
import { HOSTED_UUID } from '../hosted-file-history.js';
import { parseHostedModelConfigDigest } from '../hosted-model-config.js';
import {
  HostedRestoreKeptBytes,
  readerWithVerified,
} from '../hosted-restore-kept-bytes.js';
import {
  parseSessionSkillsRef,
  readHostedSkills,
} from '../hosted-skill-catalog.js';
import { parseHostedTodoState } from '../hosted-todo-session.js';
import { parseHostedActionOptions } from '../hosted-tool-approval.js';
import {
  HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
} from '../hosted-workspace-broker.js';
import { object, record } from './session-http.js';
import type { HostedSession } from './session-state.js';
import { isWakeOwnedInput } from './wake-recovery.js';

/** References whose resources a cold Workspace load verifies at once. （コールドなワークスペースロードが一度に検証する参照の数＝並列読み取りのバッチサイズ） */
const RESTORE_READ_BATCH = 32;

/**
 * Resource kinds a cold Workspace load descends into. Of the resources that
 * opening the Session verified, those of these kinds are queued again, so
 * what they reference is verified too; the rest are not read again.
 *
 * 日本語
 * コールドなワークスペースロードが中まで降りていく（入れ子の参照を辿る）リソース種別。セッションの
 * オープン時に検証済みのリソースのうち、これらの種別のものは再びキューに入れられ、それらが参照する
 * ものも検証される。それ以外は再読み込みしない。
 */
const RESTORE_CONTAINER_KINDS = new Set([
  'managed-action-options',
  'hosted-approval-continuation',
  'hosted-model-request',
  'hosted-turn-cleanup',
  'managed-definition',
  'managed-session_metadata',
  'managed-config_install',
  'managed-extension-config-bundle',
  'managed-extension-contributions',
  'managed-extension-root',
  'managed-file_history',
  'managed-todo_state',
  'managed-tool-outcome',
  'managed-tool-result-manifest',
  'managed-checkpoint',
  'managed-checkpoint-history',
  'managed-hook-plan',
  'managed-hook-message-chunks',
]);

// 【補足】ジャーナルの tool.receipt イベント（シェル実行の受領）から、ツール結果（outcome）リソースを読み、
// 受領と outcome・マニフェスト・履歴（history）の整合性を厳密に検査して、必要な値をまとめて返す。
// decision は capture が complete なら 'committed'（結果確定）、それ以外は 'blocked'。
// 1 つでも食い違えば例外（改ざん・破損・バージョン違いの検出）。
// isDeepStrictEqual は Node.js の深い等価比較（Java の Objects.deepEquals に近い）。
async function readShellReceipt(
  session: HostedSession,
  receipt: ManagedSessionEvent,
) {
  const executionCallId = receipt.payload['executionCallId'];
  if (typeof executionCallId !== 'string')
    throw new Error('Original Shell receipt has no execution identity.');
  const ref = assertManagedSessionDurableRef(
    receipt.payload['toolOutcomeRef'],
    'original Shell outcome',
  );
  const outcome = object(
    JSON.parse((await session.managed.resources.read(ref)).toString('utf8')),
  );
  const history = object(outcome?.['history']);
  const envelope = parseToolResultEnvelope(outcome?.['envelope']);
  const manifest = envelope.capture?.manifest ?? null;
  const decision: 'committed' | 'blocked' =
    envelope.capture?.captureStatus === 'complete' ? 'committed' : 'blocked';
  if (
    ref.kind !== 'managed-tool-outcome' ||
    outcome?.['schemaVersion'] !== 1 ||
    outcome['decision'] !== decision ||
    !isDeepStrictEqual(outcome['manifestRef'], manifest) ||
    !isDeepStrictEqual(
      receipt.payload['resultRef'],
      decision === 'committed' ? manifest : null,
    ) ||
    !isDeepStrictEqual(
      receipt.payload['resources'],
      manifest ? [manifest] : [],
    ) ||
    receipt.payload['historyRevision'] !== receipt.sequence ||
    typeof history?.['messageId'] !== 'string' ||
    !HOSTED_UUID.test(history['messageId']) ||
    typeof history['timestamp'] !== 'string' ||
    typeof history['model'] !== 'string' ||
    !Array.isArray(history['parts'])
  )
    throw new Error('Original Shell receipt or history conflicts.');
  return {
    executionCallId,
    ref,
    envelope,
    manifest,
    decision,
    history: {
      messageId: history['messageId'],
      timestamp: history['timestamp'],
      model: history['model'],
      parts: history['parts'],
    },
  };
}

// 【補足】復元検証の公開入口。checkWorkspaceRestore() で検証し、保持したメッセージ本文を
// 投影（projection）のキャッシュに渡してから、throughSequence までのトランスクリプトを投影する。
// 戻り値: 公開（publication）が不完全（キャプチャ未完了の受領がある）なら true。
// preverified はセッションオープン時に検証済みの resourceId → 参照 の Map。
export async function verifyWorkspaceRestore(
  session: HostedSession,
  preverified: ReadonlyMap<string, ManagedSessionDurableRef>,
  toolResults: DurableToolResultResourceStore,
  throughSequence: number,
): Promise<boolean> {
  const { incomplete, messages } = await checkWorkspaceRestore(
    session,
    preverified,
    toolResults,
    throughSequence,
  );
  // Every check passed. The message bodies the checks kept go to the
  // projection's cache, so projecting the history does not read them again.
  //
  // 日本語
  // すべての検査に合格した。検査が保持したメッセージ本文は投影のキャッシュへ渡すので、履歴を投影する際に再読み込みしない。
  for (const { ref, bytes } of messages.entries())
    session.managed.sink.rememberMessageBody(ref, bytes);
  messages.clear();
  await session.managed.sink.project(throughSequence);
  return incomplete;
}

/**
 * The checks of `verifyWorkspaceRestore`. Returns whether a publication is
 * incomplete, and the verified message bodies it kept for the projection.
 * Everything else the checks hold, the kept manifests among it, is released
 * when they return, before the projection fills the shared body cache.
 *
 * 日本語
 * `verifyWorkspaceRestore` の検査部分。公開が不完全かどうかと、投影用に保持した検証済みメッセージ本文を
 * 返す。検査が保持するその他のもの（保持したマニフェストを含む）は、投影が共有本文キャッシュを埋める前、
 * この関数が戻る時点で解放される。
 *
 * 【補足】処理の流れ:
 * 1. preverified のうちコンテナ種別は再走査（descend）、それ以外は検証済みとして登録。
 * 2. MCP 設定がピン留めされたサーバーと一致するか、ジャーナルのドメインが対応済みかを検査。
 * 3. ヘッダーと全イベントの `...Ref` / `resources` フィールドから参照を集め、RESTORE_READ_BATCH 件ずつ
 *    並列に readRef()。verifyRef() は種別ごとに中身を解析し、入れ子の参照を readRef() したり refs に追加したりする。
 * 4. 公開（publication）があれば各シェル受領を公開オーナーに /receipts/verify で照合する。
 * 5. ツール結果マニフェストを、デタッチ実行（バックグラウンドのシェル/モニター）の系譜とそれ以外に分け、
 *    内容のハッシュ（SHA-256）や系譜のチェーン整合性を検証する。
 */
async function checkWorkspaceRestore(
  session: HostedSession,
  preverified: ReadonlyMap<string, ManagedSessionDurableRef>,
  toolResults: DurableToolResultResourceStore,
  throughSequence: number,
): Promise<{ incomplete: boolean; messages: HostedRestoreKeptBytes }> {
  const { authority, resources } = session.managed;
  // Checkpoints are parsed from the bytes their verification read. The
  // verified bytes of manifests and of message bodies are kept, each within
  // its own budget: the manifests serve the manifest loop and the manifest
  // reads of the content checks below, and the message bodies are returned
  // for the projection.
  //
  // 日本語
  // チェックポイントは、その検証が読んだバイト列から解析する。マニフェストとメッセージ本文の検証済み
  // バイト列は、それぞれ独自の予算（メモリ上限）内で保持する: マニフェストはマニフェストのループと下の
  // 内容検査のマニフェスト読み取りに使い、メッセージ本文は投影用に返す。
  const keptManifests = new HostedRestoreKeptBytes();
  const keptMessages = new HostedRestoreKeptBytes();
  const segmentStore = new ResourceToolResultSegmentStore({
    // The checks only read through it.
    // 検査はこれを読み取りにしか使わない（publish は常に失敗させる）。
    publish: () =>
      Promise.reject(new Error('The restore verification publishes nothing.')),
    read: (ref) => {
      const bytes = keptManifests.get(ref);
      return bytes !== undefined
        ? Promise.resolve(bytes)
        : toolResults.read(ref);
    },
  });
  const manifests = new Map<string, ManagedSessionDurableRef>();
  // What opening the Session verified is checked for conflicting references
  // but not read again, except the kinds this verification descends into,
  // which are queued with the other references below.
  //
  // 日本語
  // セッションのオープンで検証済みのものは、参照の衝突は検査するが再読み込みはしない。ただしこの検証が
  // 中へ降りていく種別は例外で、下で他の参照と一緒にキューに入れる。
  // 【補足】verified は resourceId → { 参照, 検証完了の Promise }。同じリソースを複数の参照が指しても
  // 1 回しか読まない（Promise を共有するメモ化）。同じ ID で中身の異なる参照があれば衝突エラー。
  const verified = new Map<
    string,
    { ref: ManagedSessionDurableRef; done: Promise<void> }
  >();
  const descend: ManagedSessionDurableRef[] = [];
  for (const [id, ref] of preverified) {
    if (RESTORE_CONTAINER_KINDS.has(ref.kind)) descend.push(ref);
    else verified.set(id, { ref, done: Promise.resolve() });
  }
  const publicationManifests = new Set<string>();
  let incomplete = false;
  function readRef(ref: ManagedSessionDurableRef): Promise<void> {
    const previous = verified.get(ref.resourceId);
    if (previous) {
      if (!managedSessionDurableRefsEqual(previous.ref, ref))
        return Promise.reject(
          new Error('Hosted resource references conflict.'),
        );
      return previous.done;
    }
    const done = verifyRef(ref);
    verified.set(ref.resourceId, { ref, done });
    return done;
  }
  // 【補足】リソースを 1 つ読み、種別ごとに中身を検証する。readRef → verifyRef → readRef ... と
  // 再帰的に入れ子の参照を辿る（前回レコード参照の連鎖、定義が指すスキル/指示、チェックポイントの各参照など）。
  // 関数宣言（function）なので巻き上げ（hoisting）され、宣言より前の readRef から呼べる。
  async function verifyRef(ref: ManagedSessionDurableRef): Promise<void> {
    const bytes = await resources.read(ref);
    if (ref.kind === MANAGED_MESSAGE_KIND) keptMessages.keep(ref, bytes);
    if (ref.kind === 'managed-tool-result-manifest') {
      manifests.set(ref.resourceId, ref);
      keptManifests.keep(ref, bytes);
    }
    if (ref.kind === 'managed-todo_state') {
      parseHostedTodoState(bytes);
      const previous = object(JSON.parse(bytes.toString('utf8')))?.[
        'previousRecordRef'
      ];
      if (previous)
        await readRef(
          assertManagedSessionDurableRef(
            previous as ManagedSessionJsonValue,
            'previous Todo state',
          ),
        );
    }
    if (
      ref.kind === 'managed-session_metadata' ||
      ref.kind === 'managed-file_history'
    ) {
      const metadata = object(JSON.parse(bytes.toString('utf8')));
      if (
        !metadata ||
        (ref.kind === 'managed-session_metadata'
          ? typeof metadata['title'] !== 'string'
          : metadata['schemaVersion'] !== 1)
      )
        throw new Error('Hosted recovery layout is unsupported.');
      if (ref.kind === 'managed-file_history')
        parseHostedFileHistoryState(
          metadata['state'],
          authority.sessionHeader.sessionKey.sessionId,
        );
      if (metadata['previousRecordRef'])
        await readRef(
          metadata['previousRecordRef'] as unknown as ManagedSessionDurableRef,
        );
    }
    if (
      HOSTED_RECOVERY_RESOURCE_KINDS.has(ref.kind) ||
      ref.kind === 'managed-action-options'
    ) {
      const body =
        ref.kind === 'managed-action-options'
          ? parseHostedActionOptions(bytes)
          : parseHostedRecoveryResource(
              bytes,
              authority.sessionHeader.sessionKey,
              ref.kind,
            );
      for (const nested of hostedRecoveryReferences(body))
        await readRef(nested);
    }
    if (ref.kind === 'managed-definition') {
      const definition = object(JSON.parse(bytes.toString('utf8')));
      parseHostedModelConfigDigest(definition?.['modelConfigDigest']);
      const sessionSkills = parseSessionSkillsRef(
        definition?.['sessionSkillsRef'],
      );
      if (sessionSkills) {
        await readRef(sessionSkills);
        await readHostedSkills(sessionSkills, resources);
      }
      const pin = parseHostedAgentDefinition(definition?.['agentDefinition']);
      if (pin?.instructionsRef) {
        await readRef(pin.instructionsRef);
        await readHostedAgentInstructions(pin, resources);
      }
      if (pin?.skillsRef) {
        await readRef(pin.skillsRef);
        await readHostedSkills(pin.skillsRef, resources);
      }
    }
    if (ref.kind === 'managed-tool-outcome') {
      const outcome = object(JSON.parse(bytes.toString('utf8')));
      if (outcome?.['manifestRef'])
        await readRef(
          assertManagedSessionDurableRef(
            outcome['manifestRef'] as ManagedSessionJsonValue,
            'outcome manifest',
          ),
        );
    }
    if (ref.kind === 'managed-checkpoint') {
      // The checkpoint itself comes from the bytes just read; only its
      // history pages, if any, are read through the Store.
      //
      // 日本語
      // チェックポイント本体は今読んだバイト列から得る。その履歴ページ（あれば）だけを Store 経由で読む。
      // 【補足】refs.push(...) は、下で宣言される refs 配列（バッチ処理中のループ対象）へ後から参照を追加する。
      // ループは refs.length を毎回評価するので、追加分も後続バッチで検証される。
      // ファイル履歴やメディア出力を含むチェックポイントは未対応レイアウトとして拒否する。
      const checkpoint = await readHarnessCheckpoint(
        readerWithVerified(resources, ref, bytes),
        ref,
      );
      refs.push(...collectNestedResourceRefs(ref, bytes));
      if (
        checkpoint.resume.fileHistoryRef ||
        checkpoint.output.mediaRefs.length
      )
        throw new Error('Hosted recovery layout is unsupported.');
      const checkpointRefs = [
        checkpoint.resume.apiHistoryRef,
        checkpoint.resume.artifactRef,
        checkpoint.resume.goalRecordsRef,
        checkpoint.resume.goalCheckpointWindowRef,
        checkpoint.resume.tokenCountsRef,
        checkpoint.resume.uiTelemetryRef,
        checkpoint.resume.attributionRef,
        checkpoint.attempt?.routeRef,
        checkpoint.attempt?.capabilityRef,
        checkpoint.attempt?.samplingRef,
        checkpoint.attempt?.usageRef,
        ...(checkpoint.tools?.items.map((item) => item.outcomeRef) ?? []),
        checkpoint.approval?.optionsRef,
        checkpoint.approval?.decisionRef,
        checkpoint.approval?.invocationRef,
        checkpoint.output.llmContentRef,
        checkpoint.output.hookResultRef,
      ];
      for (const nested of checkpointRefs) {
        if (nested) await readRef(nested);
      }
    }
    if (ref.kind === 'managed-checkpoint-history') {
      refs.push(...collectNestedResourceRefs(ref, bytes));
    }
    if (ref.kind === 'managed-hook-plan') {
      const plan = object(JSON.parse(bytes.toString()));
      if (!plan) throw new Error('Hosted Hook plan is invalid.');
      if (plan['messagesRef'] !== undefined)
        await readRef(
          assertManagedSessionDurableRef(
            plan['messagesRef'] as ManagedSessionJsonValue,
            'Hook messages',
          ),
        );
    }
    if (ref.kind === 'managed-hook-message-chunks') {
      const parts = object(JSON.parse(bytes.toString()))?.['parts'];
      if (!Array.isArray(parts))
        throw new Error('Hosted Hook message manifest is invalid.');
      for (const part of parts)
        await readRef(
          assertManagedSessionDurableRef(part, 'Hook message part'),
        );
    }
  }
  const header = authority.sessionHeader;
  for (const entry of authority.extensionRecordsInDomain('mcp_configuration')) {
    const configuration = parseMcpConfiguration(entry.record);
    if (
      !session.mcp?.servers.some(
        (server) => server.serverId === configuration.serverId,
      )
    )
      throw new Error('Hosted MCP configuration is not pinned.');
  }
  const events = authority.eventsInSequenceRange(1, throughSequence);
  // 【補足】許可リスト方式: 下に列挙したドメイン以外の domain.committed が 1 つでもあれば復元を拒否する
  // （このコードが解釈できない状態を黙って無視しないため）。一部は MCP/拡張が有効なときだけ許可される。
  for (const event of events) {
    if (
      event.kind === 'domain.committed' &&
      ![
        'session_metadata',
        ...(session.mcp || session.extensions?.enabled
          ? ['config_install']
          : []),
        ...(session.extensions?.enabled ? ['tool_stage'] : []),
        'hook_registration',
        'hook_execution',
        'file_history',
        'history_maintenance',
        'todo_state',
        ...(session.mcp ? ['mcp_configuration', 'mcp_operation'] : []),
        // H3 families: an admitted child_run or monitor_run journal is
        // exactly what a workspace-profile load must restore, driven by
        // their own record parsers up front.
        // （H3 系: 受理済みの child_run / monitor_run のジャーナルこそ、ワークスペースプロファイルの load が
        // 復元すべきもので、事前にそれぞれのレコードパーサーで処理される）
        'child_run',
        'monitor_run',
        // H6: definitions and runs, parsed by their own bodies.
        // （H6: 定義と実行。それぞれの本体で解析される）
        'schedule',
        'automation_run',
        // H4b: the parent acceptance joins its child_run chains.
        // （H4b: 親の受理が子の child_run チェーンに合流する）
        'child_acceptance',
        // H4d-b: messages along the lineage, outbox entries and receipts.
        // （H4d-b: 系譜に沿ったメッセージ、送信箱のエントリと受領）
        'session_message',
        // H5: channel routes and deliveries, parsed by their own bodies.
        // （H5: チャネルのルートと配信。それぞれの本体で解析される）
        'channel_route',
        'channel_delivery',
        // H4e-b1: the lead's team roster and board.
        // （H4e-b1: リーダーのチーム名簿とボード）
        'team_state',
        'team_task',
        'team_plan',
        // H4e-b3: member command ledgers — the outbox entries, the
        // lead's inbound receipts, and the replies they carry.
        // （H4e-b3: メンバーのコマンド台帳。送信箱のエントリ、リーダーの受信受領、それらが運ぶ返信）
        'session_command',
      ].includes(event.payload['domain'] as string)
    )
      throw new Error('Hosted recovery domain is unsupported.');
  }
  const refs = [
    header.definitionRef,
    header.rootSnapshotRef,
    ...(header.baseTranscriptProof ? [header.baseTranscriptProof] : []),
  ];
  for (const event of events) {
    for (const [field, value] of Object.entries(event.payload)) {
      if (field.endsWith('Ref') && value !== null && value !== undefined) {
        refs.push(value as unknown as ManagedSessionDurableRef);
      } else if (field === 'resources' && Array.isArray(value)) {
        for (const ref of value)
          refs.push(ref as unknown as ManagedSessionDurableRef);
      }
    }
  }
  refs.push(...descend);
  // Independent reads, a bounded batch at a time; a resource several
  // references name is still read once. A batch settles fully before a
  // failure is reported, so no read outlives the verification.
  //
  // 日本語
  // 独立した読み取りを、上限付きのバッチ単位で行う。複数の参照が指すリソースでも読むのは 1 回。
  // 失敗を報告する前にバッチ全体の決着（allSettled）を待つので、検証より長生きする読み取りは残らない。
  for (let index = 0; index < refs.length; index += RESTORE_READ_BATCH) {
    const results = await Promise.allSettled(
      refs.slice(index, index + RESTORE_READ_BATCH).map((ref) => readRef(ref)),
    );
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }
  if (session.publication) {
    for (const event of authority.eventsInSequenceRange(1, throughSequence)) {
      if (event.kind !== 'tool.receipt') continue;
      const { executionCallId, ref, envelope, manifest } =
        await readShellReceipt(session, event);
      if (
        envelope.executionStatus === 'not_started' &&
        envelope.capture === null
      )
        continue;
      // A detached start handle has no publication delivery to verify, like
      // an unstarted one: its durable truth is the child_run record.
      //
      // 日本語
      // デタッチされた開始ハンドルには、未開始のものと同様、検証すべき公開配信がない。その永続的な真実は child_run レコードにある。
      if (envelope.capture?.captureStatus === 'detached') continue;
      const receipt = object(
        await session.publication.owner.request('/receipts/verify', {
          executionCallId,
          toolOutcomeRef: ref,
          manifestRef: manifest,
          historyRevision: event.sequence,
        }),
      );
      if (
        !isDeepStrictEqual(receipt?.['toolOutcomeRef'], ref) ||
        !isDeepStrictEqual(receipt?.['manifestRef'], manifest) ||
        receipt?.['historyRevision'] !== event.sequence
      )
        throw new Error('Original publication verification conflicts.');
      if (manifest) publicationManifests.add(manifest.resourceId);
      if (envelope.capture?.captureStatus !== 'complete') incomplete = true;
    }
  }
  // 【補足】マニフェストの各コンテンツについて、外部参照ならそのリソースを、インラインならセグメントを
  // 最大セグメントサイズずつ読み出して SHA-256 を計算し、記録されたダイジェストと一致するか確認する。
  // byteLength が 0 のときも 1 回は読み取る（ループ条件の `|| (byteLength === 0 && offset === 0)`）。
  const verifyContents = async (
    ref: ManagedSessionDurableRef,
    manifest: ToolResultManifest,
  ): Promise<void> => {
    for (const content of manifest.contents) {
      if ('ref' in content.body) {
        const bytes = await toolResults.read(content.body.ref);
        if (createHash('sha256').update(bytes).digest('hex') !== content.digest)
          throw new Error('Hosted tool result content is incomplete.');
      } else {
        const hash = createHash('sha256');
        for (
          let offset = 0;
          offset < content.byteLength ||
          (content.byteLength === 0 && offset === 0);
          offset += MANAGED_TOOL_RESULT_LIMITS.maxSegmentBytes
        ) {
          const read = await segmentStore.readRange({
            manifestRef: ref,
            expectedIdentity: manifest,
            streamId: content.streamId,
            offset,
            length: Math.min(
              MANAGED_TOOL_RESULT_LIMITS.maxSegmentBytes,
              content.byteLength - offset,
            ),
          });
          if (read.status !== 'ok')
            throw new Error('Hosted tool result content is incomplete.');
          hash.update(read.result);
        }
        if (hash.digest('hex') !== content.digest)
          throw new Error('Hosted tool result content is incomplete.');
      }
    }
  };
  // A detached background Shell or Monitor owns its own manifest lineage:
  // every record revision carried the then-current output manifest into
  // the verified population, so the history's pending revisions descend
  // here too. Their discipline is the record's own chain — a pending
  // revision mid-history is the ledger doing its job, not corruption, and
  // a detached capture never had a foreground receipt to expect.
  //
  // 日本語
  // デタッチされたバックグラウンドのシェルやモニターは、独自のマニフェスト系譜を所有する: レコードの
  // 各リビジョンがその時点の出力マニフェストを検証対象に持ち込んだので、履歴中の保留リビジョンもここに
  // 降りてくる。その規律はレコード自身のチェーンであり、履歴途中の保留リビジョンは台帳が正しく働いている
  // 証拠であって破損ではない。また、デタッチされたキャプチャにはもともと期待すべきフォアグラウンドの受領がない。
  // 【補足】detached は executionCallId → レコードの outputRef（未確定なら null）。
  const detached = new Map<string, ManagedSessionDurableRef | null>();
  for (const event of events) {
    if (event.kind !== 'domain.committed') continue;
    const domain = event.payload['domain'];
    if (domain !== 'child_run' && domain !== 'monitor_run') continue;
    const recordRef = assertManagedSessionDurableRef(
      event.payload['recordRef'],
      'domain record',
    );
    const record =
      domain === 'child_run'
        ? parseChildRun(
            JSON.parse((await resources.read(recordRef)).toString('utf8')),
          )
        : parseMonitorRun(
            JSON.parse((await resources.read(recordRef)).toString('utf8')),
          );
    // A child Session run (child agent or workflow) owns no output
    // manifest — its result travels the Session delivery line — so it has
    // no detached lineage to verify.
    //
    // 日本語
    // 子セッションの実行（子エージェントまたはワークフロー）は出力マニフェストを持たない（結果はセッションの
    // 配信経路で運ばれる）ので、検証すべきデタッチ系譜もない。
    if ('kind' in record && isChildSessionRun(record)) continue;
    if (record.run.executionCallId !== null)
      detached.set(record.run.executionCallId, record.outputRef);
  }
  // 【補足】マニフェストの振り分け:
  // - デタッチ実行のもの → lineages に集め、後でリビジョン順にチェーン整合性を検証。
  // - 公開ありのセッション → 公開受領で検証済みであることだけを要求。
  // - それ以外 → キャプチャ完了と内容ハッシュを検証。
  // 系譜の検証では、レコードの outputRef が null（未確定）なら全リビジョンが実行状態 unknown であること、
  // そうでなければ系譜の末尾が outputRef と一致すること、末尾が完了なら内容ハッシュも検証する。
  const lineages = new Map<
    string,
    Array<{ ref: ManagedSessionDurableRef; manifest: ToolResultManifest }>
  >();
  for (const ref of manifests.values()) {
    const manifest = parseToolResultManifestBytes(
      keptManifests.get(ref) ?? (await toolResults.read(ref)),
    );
    if (detached.get(manifest.executionCallId) !== undefined) {
      let members = lineages.get(manifest.executionCallId);
      if (members === undefined) {
        members = [];
        lineages.set(manifest.executionCallId, members);
      }
      members.push({ ref, manifest });
      continue;
    }
    if (session.publication) {
      if (!publicationManifests.has(ref.resourceId))
        throw new Error('Hosted publication has no verified receipt.');
      continue;
    }
    if (manifest.captureStatus !== 'complete')
      throw new Error('Hosted tool result capture is incomplete.');
    await verifyContents(ref, manifest);
  }
  for (const [executionCallId, members] of lineages) {
    members.sort(
      (left, right) => left.manifest.revision - right.manifest.revision,
    );
    for (let index = 1; index < members.length; index++)
      if (
        !isToolResultManifestChainLink(
          members[index - 1]!.manifest,
          members[index]!.manifest,
        )
      )
        throw new Error(
          `Detached capture lineage of ${executionCallId} broke.`,
        );
    const outputRef = detached.get(executionCallId);
    const terminal = members.at(-1)!;
    if (outputRef === null) {
      if (
        members.some((member) => member.manifest.executionStatus !== 'unknown')
      )
        throw new Error(
          `Detached capture lineage of ${executionCallId} settled no record named.`,
        );
      continue;
    }
    if (!isDeepStrictEqual(outputRef, terminal.ref))
      throw new Error(
        `Detached capture lineage of ${executionCallId} does not end at the record output.`,
      );
    if (terminal.manifest.captureStatus === 'complete')
      await verifyContents(terminal.ref, terminal.manifest);
  }
  return { incomplete, messages: keptMessages };
}

/**
 * Attributes each durable Shell receipt to the prompt whose turn ran the tool.
 *
 * Attribution never follows a monitor notification: a wake may only claim the
 * session while idle, so a receipt that follows a queued notification still
 * belongs to the occupied foreground turn. Receipts after every non-monitor
 * input settled attribute to nothing and stay unrecovered by the caller.
 *
 * 日本語
 * 永続化された各シェル受領を、そのツールを実行したターンのプロンプトに帰属させる。
 *
 * 帰属はモニター通知に従うことはない: ウェイクはアイドル時にしかセッションを占有できないので、キュー
 * 待ちの通知の後に来た受領も、占有中のフォアグラウンドターンに属する。モニター以外のすべての入力が
 * 決着した後の受領はどこにも帰属せず、呼び出し元では回復されないまま残る。
 *
 * 【補足】戻り値: promptId = 未決着の（ウェイク所有でない）入力がちょうど 1 つならその ID（回復対象のパーク
 * ターン）、それ以外は null。receipts = 各受領と帰属先プロンプトの組。
 */
export function attributeShellReceipts(
  events: readonly ManagedSessionEvent[],
): {
  promptId: string | null;
  receipts: Array<{ promptId: string; event: ManagedSessionEvent }>;
} {
  const pending = new Set<string>();
  const receipts: Array<{ promptId: string; event: ManagedSessionEvent }> = [];
  let currentPrompt: string | null = null;
  for (const event of events) {
    if (event.kind === 'input.accepted') {
      const turnId = event.payload['turnId'];
      if (typeof turnId === 'string' && !isWakeOwnedInput(event)) {
        pending.add(turnId);
        currentPrompt = turnId;
      }
    }
    if (event.kind === 'tool.receipt' && currentPrompt) {
      receipts.push({ promptId: currentPrompt, event });
    }
    if (event.kind === 'turn.settled') {
      const turnId = event.payload['turnId'];
      if (typeof turnId === 'string') {
        pending.delete(turnId);
        if (currentPrompt === turnId) currentPrompt = null;
      }
    }
  }
  return {
    promptId: pending.size === 1 ? [...pending][0] : null,
    receipts,
  };
}

// 【補足】コールドロード時にシェル受領を回復する。各受領について:
// 1. 受領の履歴メッセージがトランスクリプトに無ければ、パーク中ターンのものに限り tool_result として書き戻す
//    （それ以外のターンで欠けていれば決着済み履歴の欠落として例外）。
// 2. 結果確定（または未開始）で、チェックポイントが await_runtime かつこの実行を待っていれば、
//    resolveAwaitRuntime() で待機を解決する。
// 3. パーク中ターンの開始済み実行なら、元の tool.intent の入力からランタイムセッション ID を取り出し、
//    Broker に v3 ACK（受領確認）を送る（失敗してもログのみ）。
// 戻り値: 受領を持つパーク中ターンの promptId、無ければ null。呼び出し元: session-open.ts。
export async function recoverShellReceipts(
  session: HostedSession,
  options: HostedWorkspaceBrokerOptions,
  throughSequence: number,
): Promise<string | null> {
  const authority = session.managed.authority;
  const events = authority.eventsInSequenceRange(1, throughSequence);
  const { promptId, receipts } = attributeShellReceipts(events);
  const harness = createManagedHarnessHandle(session.managed);
  const projected = receipts.length
    ? await session.managed.sink.project(throughSequence)
    : [];
  const projectedIds = new Set(projected.map((item) => item.uuid));
  for (const { promptId: receiptPromptId, event: receipt } of receipts) {
    const { executionCallId, ref, history, envelope, manifest, decision } =
      await readShellReceipt(session, receipt);
    if (!projectedIds.has(history['messageId'])) {
      if (receiptPromptId !== promptId)
        throw new Error('Settled Shell history is missing.');
      const result = record(
        session,
        authority.sessionHeader.sessionKey.sessionId,
        'tool_result',
        projected.at(-1)?.uuid ?? null,
        {
          uuid: history['messageId'],
          timestamp: history['timestamp'],
          daemonPromptId: receiptPromptId,
          model: history['model'],
          message: { role: 'user', parts: history['parts'] as Part[] },
        },
      );
      if (
        Buffer.byteLength(JSON.stringify(result)) >
        HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes
      )
        throw new Error('Original Shell history exceeds the Session limit.');
      await session.managed.sink.write(result);
      projected.push(result);
      projectedIds.add(result.uuid);
    }
    const authorization = await authority.harnessRunAuthorization();
    if (
      (decision === 'committed' ||
        envelope.executionStatus === 'not_started') &&
      authorization.status === 'runnable' &&
      authorization.checkpoint.continuation.phase === 'await_runtime' &&
      receiptPromptId === promptId &&
      authorization.checkpoint.tools?.items.some(
        (item) => item.executionCallId === executionCallId,
      )
    )
      await harness.resolveAwaitRuntime(executionCallId, ref);
    if (
      receiptPromptId !== promptId ||
      envelope.executionStatus === 'not_started'
    )
      continue;
    const intent = events.findLast(
      (event) =>
        event.sequence < receipt.sequence &&
        event.kind === 'tool.intent' &&
        event.payload['executionCallId'] === executionCallId,
    );
    const inputRef = assertManagedSessionDurableRef(
      intent?.payload['argsRef'],
      'original Shell input',
    );
    if (inputRef.kind !== 'managed-tool-input')
      throw new Error('Original Shell Runtime owner conflicts.');
    const input = object(
      JSON.parse((await session.managed.resources.read(inputRef)).toString()),
    );
    if (
      input?.['harnessSessionId'] !==
        authority.sessionHeader.sessionKey.sessionId ||
      typeof input['runtimeSessionId'] !== 'string'
    )
      throw new Error('Original Shell Runtime owner conflicts.');
    const runtimeSessionId = assertManagedSessionStableId(
      input['runtimeSessionId'],
      'original Shell Runtime owner',
    );
    try {
      const broker = new HostedWorkspaceBroker(
        options,
        authority.sessionHeader.sessionKey,
        runtimeSessionId,
      );
      await broker.acknowledgeV3(executionCallId, {
        executionCallId,
        manifest,
        deliveryStatus: decision,
        historyRevision: decision === 'committed' ? receipt.sequence : null,
      });
    } catch (cause) {
      writeStderrLineSafe(
        'qwen serve: Tool v3 ACK failed during recovery: ' + String(cause),
      );
    }
  }
  return promptId && receipts.some((item) => item.promptId === promptId)
    ? promptId
    : null;
}
