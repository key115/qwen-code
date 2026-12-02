/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { managedToolDigest } from '../tools/managed-tool-protocol.js';
import type { ManagedSession } from './managed-session-assembly.js';
import type { ManagedSessionResourceStore } from './managed-session-storage.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionEvent,
} from './managed-session-records.js';
import { assertManagedSessionDurableRef } from './managed-session-records.js';
import {
  MANAGED_TOOL_RESULT_LIMITS,
  parseToolResultEnvelope,
  parseToolResultManifestBytes,
  type ToolResultEnvelope,
} from './managed-tool-result.js';
import type {
  ToolResultExpectedIdentity,
  ToolResultSegmentStore,
} from './managed-tool-result-store.js';
import { LocalShellResultCapture } from './local-shell-result-capture.js';

// 【補足】このファイルの役割: Shell ツール（run_shell_command）の実行結果（stdout/stderr のキャプチャ）を、
// 元のマネージドセッションのジャーナルに「tool.receipt」イベントとして受理（admit）する。
// 受理の前に、要求がこのセッション・このバインディング世代・コミット済みのチェックポイント・
// 元の tool.intent と矛盾しないことを厳密に検証する（他セッションの結果の紛れ込みや改ざんを防ぐ）。
// サブクラス: local-shell-result-session.ts / local-shell-stream-result-session.ts。
// 主な利用元: packages/cli/src/serve/hosted-shell-publisher.ts、hosted-runtime-recovery.ts（復旧時）。
// 典型的な流れ: prepare()（ID 確定とキャプチャ用 sink 作成）→ 実行・キャプチャ → accept()（受領記録）。

// 【補足】キャプチャ要求。reference はモデルから見たツール呼び出し（promptId / callId / 引数ダイジェスト）、
// capture はマネージドセッション側の識別（テナント・セッション・ターン・実行呼び出し ID・バインディング世代）。
export interface LocalShellCaptureRequest {
  readonly reference: {
    readonly sessionId: string;
    readonly promptId: string;
    readonly callId: string;
    readonly argsDigest: string;
  };
  readonly capture: {
    readonly tenantId: string;
    readonly sessionId: string;
    readonly turnId: string;
    readonly executionCallId: string;
    readonly bindingGeneration: string;
    readonly capturePolicy: 'complete_required';
    /** H3: the open-ended background family, admitted by its child_run record. （H3: 終わりのないバックグラウンド系。child_run レコードによって受理される） */
    readonly background?: boolean;
    /** H3: the same family for a Monitor watch, admitted by its monitor_run record. （H3: Monitor の監視用の同系統。monitor_run レコードによって受理される） */
    readonly monitoring?: boolean;
  };
}

// 【補足】resource ストアに 'managed-tool-outcome' として保存する結果本体。
// decision は 'committed'（完全キャプチャを履歴に反映）か 'blocked'（不完全なので履歴に結果を渡さない）。
interface SavedOutcome {
  readonly version: 1;
  readonly identity: ToolResultExpectedIdentity;
  readonly decision: 'committed' | 'blocked';
  readonly envelope: ToolResultEnvelope;
}

// 【補足】受理結果（レシート）。committed なら historyRevision に tool.receipt イベントのシーケンス番号が入る。
export interface LocalShellReceipt {
  readonly executionCallId: string;
  readonly manifest: ManagedSessionDurableRef | null;
  readonly deliveryStatus: 'committed' | 'blocked';
  readonly historyRevision: number | null;
  readonly outcomeRef: ManagedSessionDurableRef;
}

// 【補足】参照の同値比較を JSON 文字列化で行う（キー順が同じ前提の簡易な構造比較）。
function equalRef(
  left: ManagedSessionDurableRef | null,
  right: ManagedSessionDurableRef | null,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Admits captured Shell results under their original Managed Session. （キャプチャした Shell 結果を、元のマネージドセッションの下で受理する） */
export class ManagedShellResultSession {
  // 【補足】構築時点のアクティベーション（書き込み権のリース）を覚えておき、以後の書き込み前に
  // 現在のアクティベーションと一致し、active かつ期限内であることを確認する（フェンシング）。
  private readonly activation: ManagedSession['activation'];
  // 【補足】executionCallId → prepare 済み identity の JSON。同じ呼び出しに異なる ID が
  // 二重に割り当てられないことと、accept 時に「この所有者が prepare したか」の確認に使う。
  private readonly prepared = new Map<string, string>();

  // 【補足】bindingGeneration は 1〜2^63-1 の 10 進文字列（Java の long 範囲）であることを検証する。
  // BigInt と `2n ** 63n` は任意精度整数リテラル（JS の number は 2^53 までしか正確でないため）。
  // assertWriter は外部から渡される「まだ書き込み主体か」の非同期チェック。
  constructor(
    protected readonly session: ManagedSession,
    private readonly store: ToolResultSegmentStore,
    private readonly bindingGeneration: string,
    private readonly assertWriter: () => Promise<void>,
    private readonly runtimeSessionId: string,
    private readonly captureResources: ManagedSessionResourceStore = session.resources,
  ) {
    if (
      !/^[1-9][0-9]{0,18}$/.test(bindingGeneration) ||
      BigInt(bindingGeneration) > 2n ** 63n - 1n
    ) {
      throw new Error('Shell capture binding generation is invalid.');
    }
    this.activation = session.activation;
  }

  private assertActivation(): void {
    const current = this.session.authority.currentActivation;
    if (
      !current ||
      current.activationId !== this.activation.activationId ||
      current.epoch !== this.activation.epoch ||
      current.phase !== 'active' ||
      current.expiresAt <= Date.now()
    ) {
      throw new Error('Managed Session activation is no longer writable.');
    }
  }

  // 【補足】非同期の assertWriter の前後でアクティベーションを確認し、await 中に失効した場合も検出する。
  async assertWritable(): Promise<void> {
    this.assertActivation();
    await this.assertWriter();
    this.assertActivation();
  }

  // 【補足】キャプチャ開始前の準備。期待される identity を確定し、その identity に束縛された
  // キャプチャ先（LocalShellResultCapture: stdout/stderr をセグメントとして保存する sink）を返す。
  // modelCallId は既定でモデル側 callId と同じだが、ランタイム呼び出し ID が別の場合は異なる値が渡る。
  async prepare(
    request: LocalShellCaptureRequest,
    modelCallId = request.reference.callId,
  ): Promise<{
    identity: ToolResultExpectedIdentity;
    sink: LocalShellResultCapture;
  }> {
    const identity = await this.prepareIdentity(request, modelCallId, false);
    return {
      identity,
      sink: new LocalShellResultCapture(
        this.store,
        this.captureResources,
        identity,
        () => this.assertWritable(),
      ),
    };
  }

  // 【補足】検証の手順:
  //   1. 要求のテナント・セッション・ランタイムセッション・バインディング世代・ポリシーが自分と一致するか。
  //   2. チェックポイントが 'await_runtime' 段階で、該当ツール項目が in_progress の run_shell_command、
  //      かつ functionCallId と引数ダイジェストが一致するか（復旧時 recovering はアクティベーション一致を緩和）。
  //   3. 元の tool.intent イベントがチェックポイント範囲内に存在するか。
  //   4. modelCallId と callId が異なる場合、ランタイムのバインディング対応が 'dispatch' 状態で一致するか。
  //   5. 保存された元の引数を読み、ダイジェストが一致するか。
  //   6. captureId を (セッションキー, executionCallId, 世代) の SHA-256 先頭 32 桁で決定的に生成する。
  private async prepareIdentity(
    request: LocalShellCaptureRequest,
    modelCallId: string,
    recovering: boolean,
  ): Promise<ToolResultExpectedIdentity> {
    await this.assertWritable();
    const { reference, capture } = request;
    const key = this.session.authority.sessionHeader.sessionKey;
    if (
      capture.tenantId !== key.tenantId ||
      capture.sessionId !== key.sessionId ||
      reference.sessionId !== this.runtimeSessionId ||
      capture.bindingGeneration !== this.bindingGeneration ||
      capture.capturePolicy !== 'complete_required'
    ) {
      throw new Error('Tool result belongs to another Session or binding.');
    }
    const parsed = await this.session.authority.readParsedCheckpointState();
    if (!parsed?.ok)
      throw new Error('Runtime dispatch has no readable checkpoint.');
    const checkpoint = parsed.checkpoint;
    const item = checkpoint.tools?.items.find(
      (each) => each.executionCallId === capture.executionCallId,
    );
    if (
      checkpoint.continuation.phase !== 'await_runtime' ||
      (!recovering &&
        checkpoint.identity.activationId !== this.activation.activationId) ||
      checkpoint.identity.turnId !== capture.turnId ||
      checkpoint.identity.promptId !== reference.promptId ||
      item?.state !== 'in_progress' ||
      item.functionCallId !== modelCallId ||
      reference.argsDigest.replace(/^sha256:/, '') !== item.inputDigest ||
      item.toolName !== 'run_shell_command'
    ) {
      throw new Error(
        'Original Shell execution was not committed before dispatch.',
      );
    }
    const intent = this.session.authority
      .eventsInSequenceRange(1, this.session.authority.committedSequence)
      .find(
        (event) =>
          event.kind === 'tool.intent' &&
          event.payload['executionCallId'] === capture.executionCallId &&
          event.sequence <= checkpoint.identity.coveredSequence &&
          event.subject?.type === 'activation' &&
          event.subject.activationId === checkpoint.identity.activationId &&
          (recovering || event.subject.epoch === this.activation.epoch),
      );
    if (!intent) throw new Error('Original tool intent is missing.');
    if (modelCallId !== reference.callId) {
      const binding = checkpoint.runtime?.bindings.find(
        (entry) => entry.executionCallId === capture.executionCallId,
      );
      if (
        binding?.invocationBindingId !== reference.callId ||
        binding.state !== 'dispatch'
      ) {
        throw new Error('Original Shell runtime call mapping conflicts.');
      }
    }
    const argsRef = assertManagedSessionDurableRef(
      intent.payload['argsRef'],
      'tool.intent.argsRef',
    );
    if (recovering && argsRef.kind !== 'managed-tool-args') {
      throw new Error(
        'Recovered Shell capture is not a legacy foreground call.',
      );
    }
    const originalArgs = JSON.parse(
      (await this.session.resources.read(argsRef)).toString(),
    );
    if (
      managedToolDigest(originalArgs) !==
      reference.argsDigest.replace(/^sha256:/, '')
    ) {
      throw new Error('Original tool arguments conflict with capture.');
    }
    const captureId = createHash('sha256')
      .update(
        JSON.stringify([key, capture.executionCallId, this.bindingGeneration]),
      )
      .digest('hex')
      .slice(0, 32);
    const identity: ToolResultExpectedIdentity = {
      tenantId: key.tenantId,
      sessionId: key.sessionId,
      turnId: capture.turnId,
      executionCallId: capture.executionCallId,
      callId: reference.callId,
      invocationDigest: reference.argsDigest,
      bindingGeneration: this.bindingGeneration,
      captureId,
      revision: 1,
    };
    await this.assertWritable();
    const encoded = JSON.stringify(identity);
    const prior = this.prepared.get(capture.executionCallId);
    if (prior && prior !== encoded) {
      throw new Error('Original Shell capture identity conflicts.');
    }
    this.prepared.set(capture.executionCallId, encoded);
    return identity;
  }

  private receiptEvent(
    executionCallId: string,
  ): ManagedSessionEvent | undefined {
    return this.session.authority.committedReceipt(executionCallId);
  }

  private async saved(event: ManagedSessionEvent): Promise<SavedOutcome> {
    const ref = assertManagedSessionDurableRef(
      event.payload['toolOutcomeRef'],
      'tool.receipt.toolOutcomeRef',
    );
    const parsed = JSON.parse(
      (await this.session.resources.read(ref)).toString(),
    );
    if (
      parsed.version !== 1 ||
      (parsed.decision !== 'committed' && parsed.decision !== 'blocked')
    ) {
      throw new Error('Stored Shell outcome is invalid.');
    }
    return {
      version: 1,
      identity: parsed.identity as ToolResultExpectedIdentity,
      decision: parsed.decision,
      envelope: parseToolResultEnvelope(parsed.envelope),
    };
  }

  // 【補足】既にコミット済みの tool.receipt があればそれを検証してレシートとして返す（無ければ null）。
  // 再送・再試行時の冪等性を担保する入口。保存内容と identity・マニフェスト参照が食い違えば例外。
  async recorded(
    identity: ToolResultExpectedIdentity,
  ): Promise<LocalShellReceipt | null> {
    const event = this.receiptEvent(identity.executionCallId);
    if (!event) return null;
    const saved = await this.saved(event);
    if (JSON.stringify(saved.identity) !== JSON.stringify(identity)) {
      throw new Error('Original Shell receipt identity conflicts.');
    }
    const manifest = saved.envelope.capture?.manifest ?? null;
    if (
      event.payload['historyRevision'] !== event.sequence ||
      !equalRef(
        event.payload['resultRef'] as ManagedSessionDurableRef | null,
        saved.decision === 'committed' ? manifest : null,
      ) ||
      (saved.decision === 'committed' && !manifest) ||
      JSON.stringify(event.payload['resources']) !==
        JSON.stringify(manifest ? [manifest] : [])
    ) {
      throw new Error('Original Shell receipt manifest conflicts.');
    }
    return {
      executionCallId: identity.executionCallId,
      manifest,
      deliveryStatus: saved.decision,
      historyRevision: saved.decision === 'committed' ? event.sequence : null,
      outcomeRef: assertManagedSessionDurableRef(
        event.payload['toolOutcomeRef'],
        'tool.receipt.toolOutcomeRef',
      ),
    };
  }

  async accept(
    identity: ToolResultExpectedIdentity,
    candidate: ToolResultEnvelope,
  ): Promise<LocalShellReceipt> {
    return this.acceptPrepared(identity, candidate, false);
  }

  // 【補足】プロセス再起動後の復旧経路。結果を生産していたプロセスを失った前景 Shell 呼び出しを、
  // 「キャンセル済み・blocked」の結果としてのみ受理する（それ以外の形は拒否）。
  // 呼び出し元: packages/cli/src/serve/hosted-runtime-recovery.ts。
  async acceptRecoveredCancelled(
    request: LocalShellCaptureRequest,
    modelCallId: string,
    candidate: ToolResultEnvelope | undefined,
  ): Promise<LocalShellReceipt> {
    const identity = await this.prepareIdentity(request, modelCallId, true);
    const original = await this.recorded(identity);
    if (original) return original;
    const envelope = parseToolResultEnvelope(candidate);
    const capture = envelope.capture;
    if (
      envelope.executionStatus !== 'cancelled' ||
      capture?.deliveryStatus !== 'blocked' ||
      (!capture.manifest &&
        (capture.captureStatus !== 'unavailable' ||
          capture.captureReason !== 'producer_lost'))
    ) {
      throw new Error('Recovered Shell result is not a blocked cancellation.');
    }
    return this.acceptPrepared(
      identity,
      { ...envelope, capture: { ...capture, deliveryStatus: 'pending' } },
      true,
    );
  }

  // 【補足】受理の本体:
  //   1. deliveryStatus が 'pending'（未確認）の結果だけを受け付ける。既存レシートがあれば同一内容か確認して返す。
  //   2. prepare 済みの identity と一致することを確認。
  //   3. マニフェストがあれば identity・実行/キャプチャ状態の一致を検証し、complete の場合は stdout/stderr の
  //      2 ストリームが sealed であることも確認する。さらに各ストリームをセグメント単位で読み直して
  //      SHA-256 ダイジェストを再計算・照合する。マニフェストが無ければ complete=false 扱い。
  //   4. 完全なら 'committed'、そうでなければ 'blocked' として結果を resource に publish し、
  //      appendExecutionEvent で tool.receipt イベントをジャーナルに追記する（シーケンス採番時にも
  //      アクティベーションを再確認）。
  //   5. 追記後に recorded() で読み直したレシートを返す。
  private async acceptPrepared(
    identity: ToolResultExpectedIdentity,
    candidate: ToolResultEnvelope,
    recovering: boolean,
  ): Promise<LocalShellReceipt> {
    const envelope = parseToolResultEnvelope(candidate);
    if (envelope.capture?.deliveryStatus !== 'pending') {
      throw new Error('Only an unacknowledged Shell result can be accepted.');
    }
    const original = await this.recorded(identity);
    if (original) {
      const event = this.receiptEvent(identity.executionCallId)!;
      const saved = await this.saved(event);
      if (JSON.stringify(saved.envelope) !== JSON.stringify(envelope)) {
        throw new Error(
          'Original Shell result conflicts with committed receipt.',
        );
      }
      return original;
    }
    const manifestRef = envelope.capture?.manifest ?? null;
    if (
      this.prepared.get(identity.executionCallId) !== JSON.stringify(identity)
    ) {
      throw new Error('Shell result was not prepared by this Session owner.');
    }
    await this.assertWritable();
    let complete = envelope.capture?.captureStatus === 'complete';
    if (manifestRef) {
      const manifest = parseToolResultManifestBytes(
        await this.captureResources.read(manifestRef),
      );
      if (
        Object.entries(identity).some(
          ([key, value]) =>
            manifest[key as keyof ToolResultExpectedIdentity] !== value,
        ) ||
        manifest.executionStatus !== envelope.executionStatus ||
        manifest.captureScope !== 'process_pipes' ||
        manifest.capturePolicy !== 'complete_required' ||
        manifest.upstreamTruncated ||
        manifest.captureStatus !== envelope.capture?.captureStatus ||
        manifest.captureReason !== envelope.capture.captureReason ||
        (complete &&
          (manifest.contents.length !== 2 ||
            !manifest.contents.some(
              (entry) =>
                entry.streamId === 'stdout' &&
                entry.role === 'stdout' &&
                entry.state === 'sealed',
            ) ||
            !manifest.contents.some(
              (entry) =>
                entry.streamId === 'stderr' &&
                entry.role === 'stderr' &&
                entry.state === 'sealed',
            )))
      ) {
        throw new Error('Shell manifest does not bind the original execution.');
      }
      for (const entry of manifest.contents) {
        if (complete) {
          if (!('pages' in entry.body)) {
            throw new Error('Complete Shell stream has no segment pages.');
          }
          if (!recovering) {
            const prefix = await this.store.prefix({
              captureId: identity.captureId,
              streamId: entry.streamId,
            });
            if (
              prefix.status !== 'ok' ||
              !prefix.result.sealed ||
              prefix.result.byteLength !== entry.byteLength ||
              prefix.result.digest !== entry.digest ||
              prefix.result.segmentCount !==
                entry.body.pages.reduce(
                  (total, page) => total + page.segmentCount,
                  0,
                )
            ) {
              throw new Error('Complete Shell stream is not sealed.');
            }
          } else if (entry.byteLength === 0) {
            // A restored producer has no in-memory prefix. Range reads
            // verify its durable seal, including an empty sealed stream.
            // 復元されたプロデューサーはメモリ上の prefix を持たない。範囲読み取りで永続化された封印
            // （seal）を検証する。空の封印済みストリームも対象（長さ 0 の読み取りで確認する）。
            const read = await this.store.readRange({
              manifestRef,
              expectedIdentity: identity,
              streamId: entry.streamId,
              offset: 0,
              length: 0,
            });
            if (read.status !== 'ok') throw new Error(read.code);
          }
        }
        const hash = createHash('sha256');
        for (
          let offset = 0;
          offset < entry.byteLength;
          offset += MANAGED_TOOL_RESULT_LIMITS.maxSegmentBytes
        ) {
          const read = await this.store.readRange({
            manifestRef,
            expectedIdentity: identity,
            streamId: entry.streamId,
            offset,
            length: Math.min(
              MANAGED_TOOL_RESULT_LIMITS.maxSegmentBytes,
              entry.byteLength - offset,
            ),
          });
          if (read.status !== 'ok') throw new Error(read.code);
          hash.update(read.result);
        }
        if (hash.digest('hex') !== entry.digest) {
          throw new Error('Shell capture digest does not match manifest.');
        }
      }
    } else {
      complete = false;
    }
    const decision = complete ? 'committed' : 'blocked';
    const outcome: SavedOutcome = { version: 1, identity, decision, envelope };
    const outcomeBytes = Buffer.from(JSON.stringify(outcome));
    const outcomeRef = await this.session.resources.publish(
      'managed-tool-outcome',
      outcomeBytes,
    );
    const commandId = identity.executionCallId;
    const digest = createHash('sha256').update(outcomeBytes).digest('hex');
    await this.session.authority.appendExecutionEvent(
      {
        operation: 'recordToolResult',
        commandId,
        sessionKey: this.session.authority.sessionHeader.sessionKey,
        contentDigest: digest,
      },
      (sequence) => {
        this.assertActivation();
        return {
          v: 1,
          sequence,
          eventId: `tool-receipt:${commandId}`,
          sessionKey: this.session.authority.sessionHeader.sessionKey,
          kind: 'tool.receipt',
          occurredAt: Date.now(),
          payload: {
            executionCallId: commandId,
            toolOutcomeRef: outcomeRef,
            resultRef: decision === 'committed' ? manifestRef : null,
            resources: manifestRef ? [manifestRef] : [],
            historyRevision: sequence,
          },
        };
      },
      { class: 'trusted_entry' },
    );
    const receipt = await this.recorded(identity);
    if (!receipt) throw new Error('Committed Shell receipt disappeared.');
    return receipt;
  }
}
