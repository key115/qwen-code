/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import { LocalShellResultCapture } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-capture.js';
import { LocalToolResultSegmentStore } from '@qwen-code/qwen-code-core/managed-runtime/local-managed-tool-result-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { SessionWriterLease } from '@qwen-code/qwen-code-core/services/session-writer-lease.js';
import {
  parseToolResultManifestBytes,
  type ToolResultEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { LocalShellCaptureRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import type { ToolResultExpectedIdentity } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  authorizeManagedRuntime,
  managedRuntimeNoStore,
  managedRuntimeJsonBody,
  handleManagedRuntimeJsonError,
} from './managed-runtime-attestation-contract.js';
import {
  parseManagedToolReference,
  parseManagedShellCapture,
} from './managed-runtime-tool-v3-routes.js';
import { publisherFields } from './managed-shell-publisher.js';
import type { ManagedExternalContextBoot } from './managed-external-storage.js';
import type {
  ManagedShellCapturePublisher,
  ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';

// 【補足】このファイルの役割: 外部ストレージ型のマネージドランタイムで、フォアグラウンドのシェル実行結果
// （stdout/stderr）をワーカー内のローカルストアに記録し、それを Broker（管理側）が認証付き HTTP で
// 分割して読み出す「公開（publication）」チャネルを提供する。
// 流れ: begin（チャネル作成）→ シェル実行中に capture へ書き込み → finish（最終結果の確定）→
// Broker が read で 32 KiB ずつ取得・ACK → stop-drained で全チャネルが読み切られたことを証明して退役。
// 主な呼び出し元: packages/cli/src/serve/managed-runtime-attestation-worker.ts（new ManagedExternalPublication(...)、
// register(app, executor)）。ルート一覧は managed-runtime-worker-routes.ts にも載る。

// 【補足】ルートは '/internal/managed-runtime/v2/publication:begin' のようにコロン付きの名前。
// READ_BYTES は read 1 回あたりのブロックサイズ（シーケンス番号 × 32 KiB がオフセット）。
// どんな失敗も同じ CLOSED メッセージにまとめ、外部に詳細を出さない。
const PREFIX = '/internal/managed-runtime/v2/publication:';
const READ_BYTES = 32 * 1024;
const CLOSED = 'Managed Runtime publication is closed.';
export const EXTERNAL_PUBLICATION_ROUTES = Object.freeze(
  ['begin', 'read', 'renew', 'stop-drained'].map((key) =>
    Object.freeze({
      key,
      method: 'POST',
      path: PREFIX + key,
      protocolVersion: 2,
      requestBodyLimitBytes: 64 * 1024,
      responseBodyLimitBytes: 64 * 1024,
      cacheControl: 'no-store',
    }),
  ),
);

// 【補足】Channel は 1 回のシェル実行（executionCallId）に対応する公開チャネル。
// - requestDigest: begin 時の要求内容のハッシュ。再 begin / prepare 時に同一要求かを照合する。
// - capture / store / resources / lease: 出力の書き込み先、セグメントストア、イベント記録、書き込みリース。
// - delivered / acknowledged: ストリームごとに「Broker に渡した最大シーケンス」「ACK 済み最大シーケンス」（初期値 -1）。
// - final / finalReceipt: 実行完了時の結果エンベロープと、その記録の受領情報。
type Stream = 'stdout' | 'stderr';
interface Channel {
  readonly requestDigest: string;
  /**
   * The grant's horizon, which the Broker renews for as long as it owns the
   * Session. A foreground Shell may outlive one horizon, so this is not fixed
   * at `begin`: the Broker pushes each renewed value on `publication:renew`.
   *
   * 日本語
   * 許可（grant）の有効期限（horizon）。Broker はセッションを所有している間これを更新し続ける。
   * フォアグラウンドのシェルは 1 つの期限より長く動くことがあるため、`begin` 時点で固定しない。
   * Broker が `publication:renew` で更新後の値を送ってくる。
   */
  readonly horizon: { expiresAt: number };
  readonly identity: ToolResultExpectedIdentity;
  readonly capture: LocalShellResultCapture;
  readonly resources: LocalManagedSessionResourceStore;
  readonly store: LocalToolResultSegmentStore;
  readonly lease: SessionWriterLease;
  readonly delivered: Record<Stream, number>;
  readonly acknowledged: Record<Stream, number>;
  final?: ToolResultEnvelope;
  finalReceipt?: ManagedSessionDurableRef;
}

// 【補足】シェル実行要求を一意に識別するハッシュ（SHA-256）。セッション/プロンプト/呼び出し ID、
// 引数ダイジェスト、テナント、ターン、バインディング世代、キャプチャ方針、captureId を
// 配列にして JSON 化してからハッシュする（順序固定の正規化）。
function requestDigest(
  request: LocalShellCaptureRequest,
  captureId: string,
): string {
  const { reference: r, capture: c } = request;
  return createHash('sha256')
    .update(
      JSON.stringify([
        r.sessionId,
        r.promptId,
        r.callId,
        r.argsDigest,
        c.tenantId,
        c.sessionId,
        c.turnId,
        c.executionCallId,
        c.bindingGeneration,
        c.capturePolicy,
        captureId,
      ]),
    )
    .digest('hex');
}

/** The publication token rule, shared by the binding and every manifest. （公開トークン captureId の書式規則。バインディングと全マニフェストで共通） */
const CAPTURE_ID_PATTERN = /^[a-z0-9_-]{1,128}$/;

// 【補足】ManagedShellCapturePublisher（managed-runtime-tool-executor.ts）の実装。ツール実行側は
// prepare() で書き込み先（sink）を受け取り、終了時に finish() を呼ぶ。Broker 側は HTTP ルート経由で
// begin / renew / read / stop-drained を呼ぶ。begin / read / stop-drained の本体は serialize() で直列化される。
/** Foreground captures are local O1a stores; only the authenticated reader is remote. （フォアグラウンドのキャプチャはローカルの O1a ストアに置かれ、リモートなのは認証済みの読み出し側だけ） */
export class ManagedExternalPublication
  implements ManagedShellCapturePublisher
{
  /**
   * This lane's proof is the drained stop below, not an acknowledgement: the
   * worker holds no control-plane credential, so the Broker acknowledges its
   * sequences out of band and no ACK ever reaches its journal.
   *
   * 日本語
   * この経路（lane）の証明は、ACK（確認応答）ではなく下記の「読み切った上での停止（drained stop）」である。
   * ワーカーはコントロールプレーンの資格情報を持たないので、Broker はシーケンスの ACK を帯域外で行い、
   * ACK がワーカーのジャーナルに届くことはない。
   */
  readonly retiresOnDrainProof = true;
  private readonly channels = new Map<string, Channel>();
  private readonly executions = new Map<string, string>();
  private readonly retirementId = randomUUID();
  private sealed = false;
  private stopped = false;
  private drainProof?: ManagedSessionDurableRef;
  private readonly proofResources: LocalManagedSessionResourceStore;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    readonly directory: string,
    private readonly boot: ManagedExternalContextBoot,
  ) {
    this.proofResources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: directory,
      sessionKey: {
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        sessionId: randomUUID(),
      },
    });
  }

  // 【補足】Promise チェーン（tail）に処理を繋げて 1 つずつ順番に実行させる簡易ミューテックス。
  // 失敗しても tail は catch で握りつぶして続行するので、後続の処理は止まらない（結果の Promise 自体は reject される）。
  private serialize<T>(action: () => Promise<T>): Promise<T> {
    const result = this.tail.then(action);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private live(channel: Channel): void {
    if (channel.horizon.expiresAt <= Date.now()) throw new Error(CLOSED);
  }

  async begin(
    request: LocalShellCaptureRequest,
    expiresAt: number,
    captureId: string,
  ): Promise<string> {
    // 【補足】チャネルを作成してチャネル ID を返す（Broker からの publication:begin で呼ばれる）。
    // - 封印済み・テナント不一致・バックグラウンド/監視実行・captureId 不正・期限切れは拒否。
    // - 同じ executionCallId のチャネルが既にあれば（回復後の再ディスパッチ）、要求ダイジェストが一致する場合のみ
    //   期限を延ばして既存 ID を返す（冪等）。
    // - 新規はチャネル数上限 64。一時ディレクトリを作り、書き込みリース取得 → セグメントストア作成 →
    //   キャプチャ作成（書き込み前に期限とリースを検査するゲート付き）→ 'begin' イベント記録、の順。
    //   途中失敗ならストアとリースを解放する。
    return this.serialize(async () => {
      if (
        this.sealed ||
        request.capture.tenantId !== this.boot.tenantId ||
        request.capture.background ||
        request.capture.monitoring ||
        !CAPTURE_ID_PATTERN.test(captureId) ||
        !Number.isSafeInteger(expiresAt) ||
        expiresAt <= Date.now()
      )
        throw new Error(CLOSED);
      const digest = requestDigest(request, captureId);
      const priorId = this.executions.get(request.capture.executionCallId);
      if (priorId) {
        const prior = this.channels.get(priorId)!;
        // A lapsed horizon is not terminal on this path: the recovered
        // dispatch is the channel's owner, and its fresh `expiresAt` plus the
        // identical request digest are the authorization. The write gate and
        // the drain below still re-check the horizon.
        // The captured input is fixed for the execution's life; the horizon is
        // not, because the grant that bounds it is renewed. A recovered
        // dispatch therefore offers its own current horizon.
        //
        // 日本語
        // この経路では期限切れ（lapsed horizon）は終端状態ではない。回復した再ディスパッチがチャネルの所有者であり、
        // その新しい `expiresAt` と同一の要求ダイジェストが認可の根拠になる。書き込みゲートと後述の drain は
        // 引き続き期限を再検査する。
        // キャプチャ対象の入力は実行の生存期間中は固定だが、期限は固定ではない（それを縛る grant が更新されるため）。
        // したがって回復した再ディスパッチは自身の現在の期限を提示する。
        if (prior.requestDigest !== digest) throw new Error(CLOSED);
        prior.horizon.expiresAt = Math.max(prior.horizon.expiresAt, expiresAt);
        return priorId;
      }
      if (this.channels.size >= 64) throw new Error(CLOSED);
      const channelId = randomUUID();
      const directory = await mkdtemp(path.join(this.directory, 'channel-'));
      // Shared with the channel so `publication:renew` moves the capture's own
      // write gate forward while a long command is still writing.
      // チャネルと共有するオブジェクトにすることで、長時間コマンドが書き込み中でも
      // `publication:renew` がキャプチャ自身の書き込みゲートの期限を前に進められる。
      const horizon = { expiresAt };
      const sessionKey = {
        tenantId: this.boot.tenantId,
        workspaceId: this.boot.workspaceId,
        sessionId: request.capture.sessionId,
      };
      const lease = await SessionWriterLease.acquire({
        runtimeBaseDir: directory,
        sessionId: sessionKey.sessionId,
        transcriptPath: path.join(directory, 'capture.jsonl'),
        reclaimPolicy: 'never',
        takeoverPolicy: 'never',
      });
      let store: LocalToolResultSegmentStore | undefined;
      try {
        store = await LocalToolResultSegmentStore.openWritable({
          sessionKey,
          lease,
        });
        const resources = LocalManagedSessionResourceStore.create({
          runtimeBaseDir: directory,
          sessionKey,
        });
        const identity: ToolResultExpectedIdentity = {
          tenantId: sessionKey.tenantId,
          sessionId: sessionKey.sessionId,
          turnId: request.capture.turnId,
          executionCallId: request.capture.executionCallId,
          callId: request.reference.callId,
          // The manifest identity is the publication binding's own wire
          // digest, prefix included: the control plane compares it against
          // `binding.reference.argsDigest` verbatim, so a stripped digest here
          // would refuse every finished capture.
          // マニフェストの識別子は、公開バインディング自身のワイヤー上のダイジェスト（プレフィックス込み）である。
          // コントロールプレーンはこれを `binding.reference.argsDigest` とそのまま比較するので、
          // ここでプレフィックスを剥がすと、完了した全キャプチャが拒否されてしまう。
          invocationDigest: request.reference.argsDigest.startsWith('sha256:')
            ? request.reference.argsDigest
            : `sha256:${request.reference.argsDigest}`,
          bindingGeneration: request.capture.bindingGeneration,
          // The Broker's publication binding already fixed this token before
          // dispatch, and the control plane compares every finished manifest
          // against it verbatim. A worker-chosen id could never match.
          // Broker の公開バインディングがディスパッチ前にこのトークンを確定しており、コントロールプレーンは
          // 完了した全マニフェストをそれとそのまま比較する。ワーカーが選んだ ID では決して一致しない。
          captureId,
          revision: 1,
        };
        const capture = new LocalShellResultCapture(
          store,
          resources,
          identity,
          async () => {
            if (horizon.expiresAt <= Date.now()) throw new Error(CLOSED);
            await lease.assertOwnedAndUnchanged();
          },
        );
        await resources.publish(
          'external-publication',
          Buffer.from(
            JSON.stringify({
              type: 'begin',
              identity,
              requestDigest: digest,
              expiresAt,
            }),
          ),
        );
        if (this.sealed || expiresAt <= Date.now()) throw new Error(CLOSED);
        this.channels.set(channelId, {
          requestDigest: digest,
          horizon,
          identity,
          capture,
          resources,
          store,
          lease,
          delivered: { stdout: -1, stderr: -1 },
          acknowledged: { stdout: -1, stderr: -1 },
        });
        this.executions.set(request.capture.executionCallId, channelId);
        return channelId;
      } catch (error) {
        await store?.close();
        await lease.release();
        throw error;
      }
    });
  }

  // 【補足】ツール実行側（シェル実行前）から呼ばれ、begin 済みチャネルの識別情報と書き込み先（sink）を返す。
  // 要求ダイジェストが begin 時と一致しなければ拒否する（別の実行が同じチャネルに書くのを防ぐ）。
  async prepare(request: LocalShellCaptureRequest) {
    const id = this.executions.get(request.capture.executionCallId);
    const channel = id && this.channels.get(id);
    if (
      !channel ||
      this.sealed ||
      channel.requestDigest !==
        requestDigest(request, channel.identity.captureId)
    )
      throw new Error(CLOSED);
    this.live(channel);
    return { identity: channel.identity, sink: channel.capture };
  }

  // 【補足】シェル実行完了時に呼ばれ、'final' イベントを記録して最終結果を保持する。
  // identity はオブジェクトの同一性（===）で照合している（prepare() が返した同じオブジェクトであること）。
  async finish(
    identity: ToolResultExpectedIdentity,
    result: ToolResultEnvelope,
  ): Promise<void> {
    const id = this.executions.get(identity.executionCallId);
    const channel = id && this.channels.get(id);
    if (!channel || channel.identity !== identity) throw new Error(CLOSED);
    this.live(channel);
    channel.finalReceipt = await channel.resources.publish(
      'external-publication',
      Buffer.from(
        JSON.stringify({
          type: 'final',
          identity,
          capture: result.capture,
          executionStatus: result.executionStatus,
        }),
      ),
    );
    channel.final = result;
  }

  /**
   * Extends one channel to the Broker's current grant horizon. The grant is
   * bounded by the writer lease, which the Harness renews, while a foreground
   * Shell may run far longer than one lease; without this the capture would
   * close mid-command and the drain could never complete.
   *
   * 日本語
   * 1 つのチャネルの期限を、Broker の現在の grant の期限まで延長する。grant は Harness が更新する
   * 書き込みリースに縛られているが、フォアグラウンドのシェルは 1 回のリース期間よりずっと長く動くことがある。
   * これが無いと、コマンド実行の途中でキャプチャが閉じてしまい、drain が永遠に完了できなくなる。
   */
  async renew(channelId: string, expiresAt: number): Promise<void> {
    const channel = this.channels.get(channelId);
    if (
      !channel ||
      this.sealed ||
      !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now()
    )
      throw new Error(CLOSED);
    // A lapsed horizon is recoverable here for the same reason as on the
    // re-begin path: the renewing Broker is the channel's owner, and this
    // fresh `expiresAt` is its authorization.
    // 再 begin の経路と同じ理由で、ここでも期限切れは回復可能である。更新してくる Broker がチャネルの
    // 所有者であり、この新しい `expiresAt` がその認可の根拠となる。
    channel.horizon.expiresAt = Math.max(channel.horizon.expiresAt, expiresAt);
    await channel.resources.publish(
      'external-publication',
      Buffer.from(
        JSON.stringify({
          type: 'renew',
          channelId,
          expiresAt: channel.horizon.expiresAt,
        }),
      ),
    );
  }

  // 【補足】最終結果のキャプチャが 'complete' のときだけ、結果マニフェスト（各ストリームのバイト長等）を読む。
  private async manifest(channel: Channel) {
    const ref = channel.final?.capture?.manifest;
    if (!ref || channel.final?.capture?.captureStatus !== 'complete')
      throw new Error(CLOSED);
    return {
      ref,
      value: parseToolResultManifestBytes(await channel.resources.read(ref)),
    };
  }

  async read(
    channelId: string,
    streamId: Stream,
    sequence: number,
    acknowledgedSequence: number,
  ) {
    // 【補足】Broker が 1 ブロック（32 KiB）ずつ出力を取り出す。シーケンス番号のルール:
    // - acknowledgedSequence は渡し済み（delivered）以下でなければならない（未配送の ACK は不正）。
    // - 読めるのは「ACK 済み最大 + 1」まで（ACK せずに先読みし続けることはできない）。
    // - 実行がまだ終わっていなければ { state: 'pending' } を返す（Broker は後で再試行）。
    // - 最終シーケンス（endSequence）は 0 バイトの EOF ブロック。
    // 新しい ACK・新しい配送はそれぞれ 'ack' / 'read' イベントとして記録し、応答にはバイト列（base64）、
    // SHA-256 ダイジェスト、終了コード・シグナルを含める。
    return this.serialize(async () => {
      const channel = this.channels.get(channelId);
      if (!channel) throw new Error(CLOSED);
      this.live(channel);
      if (
        !Number.isSafeInteger(sequence) ||
        sequence < 0 ||
        !Number.isSafeInteger(acknowledgedSequence) ||
        acknowledgedSequence < -1 ||
        acknowledgedSequence > channel.delivered[streamId] ||
        sequence >
          Math.max(channel.acknowledged[streamId], acknowledgedSequence) + 1
      )
        throw new Error(CLOSED);
      if (!channel.final) return { state: 'pending' as const };
      const manifest = await this.manifest(channel);
      const stream = manifest.value.contents.find(
        (content) => content.streamId === streamId,
      );
      if (!stream) throw new Error(CLOSED);
      const endSequence = Math.ceil(stream.byteLength / READ_BYTES);
      if (sequence > endSequence) throw new Error(CLOSED);
      const offset = sequence * READ_BYTES;
      const length = Math.min(
        READ_BYTES,
        Math.max(0, stream.byteLength - offset),
      );
      let bytes: Buffer = Buffer.alloc(0);
      if (length) {
        const result = await channel.store.readRange({
          manifestRef: manifest.ref,
          expectedIdentity: channel.identity,
          streamId,
          offset,
          length,
        });
        if (result.status !== 'ok') throw new Error(CLOSED);
        bytes = result.result;
      }
      if (acknowledgedSequence > channel.acknowledged[streamId]) {
        await channel.resources.publish(
          'external-publication',
          Buffer.from(
            JSON.stringify({
              type: 'ack',
              channelId,
              streamId,
              sequence: acknowledgedSequence,
            }),
          ),
        );
        channel.acknowledged[streamId] = acknowledgedSequence;
      }
      const receipt = {
        channelId,
        streamId,
        sequence,
        byteLength: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex'),
        // The empty EOF sequence follows the last block instead of sharing it:
        // `acknowledgedSequence` must stay below the sequence being read, so an
        // EOF that coincided with a block could never be acknowledged and every
        // drain would report undrained.
        // 空の EOF シーケンスは最後のブロックと共有せず、その次に置く。`acknowledgedSequence` は読もうとしている
        // シーケンスより小さくなければならないので、EOF がブロックと重なっていると決して ACK できず、
        // drain は毎回「読み切っていない（undrained）」と報告してしまう。
        eof: sequence === endSequence && bytes.length === 0,
      };
      if (sequence > channel.delivered[streamId]) {
        await channel.resources.publish(
          'external-publication',
          Buffer.from(JSON.stringify({ type: 'read', ...receipt })),
        );
        channel.delivered[streamId] = sequence;
      }
      this.live(channel);
      return {
        state: 'ready' as const,
        receipt,
        bytes: bytes.toString('base64'),
        // The Broker rebuilds the result manifest from these bytes, and the
        // envelope it settles carries no process facts: without them the
        // rebuilt manifest would record an unknown exit for every call.
        // Broker はこれらのバイトから結果マニフェストを再構築するが、確定させるエンベロープにはプロセスの事実
        // （終了コード等）が含まれない。ここで渡さないと、再構築したマニフェストは全呼び出しで「終了状態不明」になる。
        exitCode: manifest.value.exitCode,
        signal: manifest.value.signal,
      };
    });
  }

  // 【補足】退役（retire）処理。まず sealed を立てて新規 begin を止め、executor.sealAdmission() で
  // ツール実行の新規受け入れも封印する。その上で
  // 全チャネルについて「最終結果があり、全ストリームが EOF まで ACK 済み」かを調べる。
  // 未完了があれば { state: 'undrained', channels } を返す（Broker が読み続ける）。
  // 全て読み切っていれば SSH 実行系を退役させ（retireSsh）、リース・世代情報・各チャネルの受領情報を含む
  // 'stop-drained' 証明を 1 回だけ記録して返す（??= で 2 回目以降は既存の証明を再利用）。
  // 途中で失敗したら 'unknown'。
  async stopDrained(executor: ManagedToolExecutor) {
    this.sealed = true;
    executor.sealAdmission(this.retirementId);
    return this.serialize(async () => {
      const pending: string[] = [];
      for (const [id, channel] of this.channels) {
        this.live(channel);
        if (!channel.final) {
          pending.push(id);
          continue;
        }
        const manifest = await this.manifest(channel);
        if (
          manifest.value.contents.some(
            (stream) =>
              channel.acknowledged[stream.streamId as Stream] !==
              Math.ceil(stream.byteLength / READ_BYTES),
          )
        )
          pending.push(id);
      }
      if (pending.length)
        return { state: 'undrained' as const, channels: pending };
      try {
        if (!this.stopped) {
          await executor.retireSsh(this.retirementId);
          this.stopped = true;
        }
        this.drainProof ??= await this.proofResources.publish(
          'external-publication',
          Buffer.from(
            JSON.stringify({
              type: 'stop-drained',
              leaseId: this.boot.leaseId,
              epoch: this.boot.epoch,
              runtimeIncarnation: this.boot.runtimeIncarnation,
              registrationRevision: this.boot.storage.registrationRevision,
              retirementId: this.retirementId,
              channels: [...this.channels].map(([id, channel]) => ({
                id,
                final: channel.finalReceipt,
                acknowledged: channel.acknowledged,
              })),
            }),
          ),
        );
      } catch {
        return { state: 'unknown' as const };
      }
      for (const channel of this.channels.values()) this.live(channel);
      return {
        state: 'drained' as const,
        proof: this.drainProof,
        receipts: [...this.channels].map(([channelId, channel]) => ({
          channelId,
          receipt: channel.finalReceipt,
        })),
      };
    });
  }

  // 【補足】4 つの公開ルートを Express に登録する。パス中の ':' は Express のパラメーター記法と
  // 衝突するため '\\:' でエスケープしている。各リクエストはランタイム認証に加え、ヘッダーの
  // ストレージ登録リビジョンとランタイム世代（incarnation）がこのワーカーと一致するか確認し、
  // publisherFields でボディのキー集合が期待どおり（過不足なし）であることを確認してから各メソッドへ振り分ける。
  // 失敗は全て 409。
  register(app: Application, executor: ManagedToolExecutor): void {
    for (const route of EXTERNAL_PUBLICATION_ROUTES) {
      app.post(
        route.path.replace(':', '\\:'),
        managedRuntimeNoStore,
        authorizeManagedRuntime(this.boot),
        managedRuntimeJsonBody(route.requestBodyLimitBytes),
        async (req: Request, res: Response) => {
          try {
            if (
              req.get('X-Qwen-Managed-Storage-Revision') !==
                String(this.boot.storage.registrationRevision) ||
              req.get('X-Qwen-Managed-Runtime-Incarnation') !==
                this.boot.runtimeIncarnation
            )
              throw new Error(CLOSED);
            if (route.key === 'begin') {
              const body = publisherFields(req.body, [
                'protocolVersion',
                'reference',
                'capture',
                'expiresAt',
                'captureId',
              ]);
              const reference = parseManagedToolReference(body['reference']);
              const capture = parseManagedShellCapture(body['capture']);
              if (
                body['protocolVersion'] !== 2 ||
                !reference ||
                !capture ||
                typeof body['expiresAt'] !== 'number' ||
                typeof body['captureId'] !== 'string'
              )
                throw new Error(CLOSED);
              const channelId = await this.begin(
                { reference, capture },
                body['expiresAt'],
                body['captureId'],
              );
              res.json({ protocolVersion: 2, channelId });
            } else if (route.key === 'renew') {
              const body = publisherFields(req.body, [
                'protocolVersion',
                'channelId',
                'expiresAt',
              ]);
              if (
                body['protocolVersion'] !== 2 ||
                typeof body['channelId'] !== 'string' ||
                typeof body['expiresAt'] !== 'number'
              )
                throw new Error(CLOSED);
              await this.renew(body['channelId'], body['expiresAt']);
              res.json({ protocolVersion: 2, renewed: true });
            } else if (route.key === 'read') {
              const body = publisherFields(req.body, [
                'protocolVersion',
                'channelId',
                'streamId',
                'sequence',
                'acknowledgedSequence',
              ]);
              if (
                body['protocolVersion'] !== 2 ||
                typeof body['channelId'] !== 'string' ||
                (body['streamId'] !== 'stdout' &&
                  body['streamId'] !== 'stderr') ||
                typeof body['sequence'] !== 'number' ||
                typeof body['acknowledgedSequence'] !== 'number'
              )
                throw new Error(CLOSED);
              res.json({
                protocolVersion: 2,
                ...(await this.read(
                  body['channelId'],
                  body['streamId'],
                  body['sequence'],
                  body['acknowledgedSequence'],
                )),
              });
            } else {
              const body = publisherFields(req.body, [
                'protocolVersion',
                'channel',
              ]);
              if (body['protocolVersion'] !== 2 || body['channel'] !== 'all')
                throw new Error(CLOSED);
              res.json({
                protocolVersion: 2,
                ...(await this.stopDrained(executor)),
              });
            }
          } catch {
            res.status(409).json({
              code: 'managed_runtime_publication_closed',
              error: CLOSED,
            });
          }
        },
        handleManagedRuntimeJsonError,
      );
    }
  }

  // 【補足】ワーカー終了時の後始末。封印し、実行中の直列化処理の完了を待ってから、
  // 各チャネルのストアを閉じて書き込みリースを解放する。
  async close(): Promise<void> {
    this.sealed = true;
    await this.tail;
    for (const channel of this.channels.values()) {
      await channel.store.close();
      await channel.lease.release();
    }
  }
}
