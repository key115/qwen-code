/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッション側で動く「Shell パブリッシャー（publisher）」の実装。
// マネージドランタイムのワーカー（実際にシェルコマンドを実行するプロセス）は、実行出力
// （stdout/stderr）や終了結果を、このパブリッシャーが 127.0.0.1 上で開く小さな HTTP サーバーへ
// RPC で送ってくる（ワーカー側: ./managed-shell-publisher.ts の RemoteShellCapture）。
// パブリッシャーはそれを永続ストア（リソースストア + セッションジャーナル）へ記録する。
// 主な操作（POST 本文の operation）:
// - prepare: 登録済みキャプチャの書き込み先（sink）を準備し、識別情報を返す
// - write / finish: stdout/stderr のバイト列を順序（offset）どおり追記し、ストリーム終了を記録
// - finalize: プロセスの終了情報で結果エンベロープ（ToolResultEnvelope）を確定する
// - accept: クライアントが見た結果を受理し、永続的な受領書（receipt）を返す
// - deliver: Phase 3b のワーカー所有バックグラウンド実行からの配信エントリを順に適用する
// フォアグラウンド実行（モデルのツール呼び出し 1 回分）と、バックグラウンド実行
// （child_run = バックグラウンドシェル、monitor_run = Monitor の監視）の 2 系統を扱う。
// 生成元: hosted-workspace-tool-turn.ts、hosted-background-delivery-recovery.ts。
// 関連: hosted-monitor-remote-executor.ts（setMonitorObserver）、hosted-child-run-session.ts、
//       hosted-monitor-session.ts（記録の前進・決着）。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  ManagedShellResultSession,
  type LocalShellCaptureRequest,
  type LocalShellReceipt,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-shell-result-session.js';
import { LocalShellStreamResultSession } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-stream-result-session.js';
import type { LocalShellStreamCapture } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-stream-capture.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ToolResultExpectedIdentity } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import type { HostedChildRunSession } from './hosted-child-run-session.js';
import type { HostedMonitorSession } from './hosted-monitor-session.js';
import { buildMonitorNotificationInput } from './hosted-monitor-notification.js';
import type { LocalShellResultCapture } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-capture.js';
import {
  HOSTED_TOOL_RESULT_RESOURCE_LIMITS,
  ResourceToolResultSegmentStore,
  type DurableToolResultResourceStore,
} from '@qwen-code/qwen-code-core/managed-runtime/resource-tool-result-store.js';
import {
  parseToolResultEnvelope,
  parseToolResultManifest,
  type ToolResultEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import {
  MANAGED_DELIVERY_REQUEST_LIMIT_BYTES,
  parseManagedDeliveryEntry,
  type ManagedDeliveryEntry,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-delivery-entry.js';
import type { ManagedSessionInputRequest } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  boundedShellPreview,
  HOSTED_SHELL_PUBLISHER_PATH,
  SHELL_PUBLISHER_BODY_LIMIT,
  publisherFields,
  publisherObject,
  type ShellPublisherDescriptor,
} from './managed-shell-publisher.js';

// 【補足】登録済みキャプチャ（1 回のシェル実行）の状態。executionCallId をキーに captures に保持。
// - request / modelCallId: 登録時の要求とモデルの呼び出し ID（restored の場合は無い）
// - admission: 結果を永続化するセッション（フォアグラウンドは ManagedShellResultSession、
//   バックグラウンドは LocalShellStreamResultSession）
// - restored: 再ロード後に復元されたスロット（Phase 3b の再アタッチ用。prepare 等は不可）
// - offsets / ended: ストリームごとの書き込み済みバイト数と終了フラグ（順序検証用）
// - prepared / finalizing / accepting: 各段階の Promise をキャッシュし、同時・重複要求を 1 回に
//   まとめる（同じ Promise を返すことで冪等にする）
// - envelope: 確定した結果エンベロープ
interface RegisteredCapture {
  readonly request?: LocalShellCaptureRequest;
  readonly modelCallId?: string;
  readonly admission?:
    | ManagedShellResultSession
    | LocalShellStreamResultSession;
  readonly restored?: boolean;
  readonly store: ResourceToolResultSegmentStore;
  readonly offsets: { stdout: number; stderr: number };
  readonly ended: { stdout: boolean; stderr: boolean };
  prepared?: Promise<{
    identity: ToolResultExpectedIdentity;
    sink: LocalShellResultCapture | LocalShellStreamCapture;
  }>;
  sink?: LocalShellResultCapture | LocalShellStreamCapture;
  envelope?: ToolResultEnvelope;
  finalizing?: Promise<ToolResultEnvelope>;
  accepting?: Promise<LocalShellReceipt>;
  // H3: the open-ended background capture of a proven child_run or
  // monitor_run start, with the manifest revisions it has already
  // forwarded to the record. A Monitor watch also carries the observer
  // the hosted observation loop registers on it. A finalize the record's
  // state refused is remembered as `refusedBody` until `settleAttached`
  // re-drives it, so a watch that ended before its start receipt landed
  // still completes its own settle without any client retry.
  //
  // 日本語
  // H3: 開始が証明された child_run または monitor_run の、終わりの決まっていないバックグラウンド
  // キャプチャと、記録（record）へ転送済みのマニフェストのリビジョン。Monitor の監視では、Hosted の
  // 観測ループが登録するオブザーバー（observer）も持つ。記録の状態によって拒否された finalize は
  // `settleAttached` が再駆動（re-drive）するまで `refusedBody` として記憶されるので、開始の受領書が
  // 記録される前に終わった監視でも、クライアントの再試行なしに自身の決着（settle）を完了できる。
  // 【補足】remainder / decoder: Monitor の stdout を行単位に分割するための未完了行バッファと
  // UTF-8 デコーダー（マルチバイト文字がチャンク境界で切れても壊さない）。
  background?: {
    sink?: LocalShellStreamCapture;
    lastManifest: ManagedSessionDurableRef | null;
    recordDomain: 'child_run' | 'monitor_run';
    remainder: string;
    decoder: StringDecoder;
    refusedBody?: Record<string, unknown>;
    // A refused finalize whose record is already attached re-drives
    // itself: the route's stash alone cannot heal a stranded record whose
    // worker finalized exactly once and moved on. Attempts are bounded,
    // and any in-flight attempt joins the drain's wait set so a Session
    // close can never outrun it.
    // 拒否された finalize のうち、記録がすでにアタッチ済みのものは自分自身を再駆動する: ルート側の
    // 退避（stash）だけでは、ワーカーが一度だけ finalize して先へ進んでしまった取り残しの記録を
    // 回復できないため。試行回数には上限があり、実行中の試行は drain の待ち集合に加わるので、
    // Session の終了処理がそれを追い越すことはない。
    redrive?: NodeJS.Timeout;
    redriveAttempts?: number;
    redriveInFlight?: Promise<void>;
    observer?: {
      onLine: (line: string) => void;
      // stopRequested marks a platform-driven stop (#13856 A8).
      // stopRequested はプラットフォーム主導の停止であることを示す（#13856 A8）。
      onExit: (
        failed: boolean,
        stopRequested?: boolean,
      ) => Promise<void> | void;
    };
  };
}

// 【補足】バックグラウンド指定（capture.background）を持ちうるキャプチャ要求。
// `&` は交差型（intersection type）で、両方の型のメンバーを併せ持つ型を作る。
type BackgroundCaptureRequest = LocalShellCaptureRequest & {
  readonly capture: { readonly background?: boolean };
};

// Bounded self re-drive of a refused finalize: one transient 5xx cannot
// strand an attached record, and neither can a brief store outage.
// 拒否された finalize の、上限付きの自己再駆動: 一時的な 5xx が 1 回起きても、ストアが短時間停止しても、
// アタッチ済みの記録を取り残さない。
// 【補足】待ち時間は (試行回数-1) × 250ms の線形バックオフ、最大 3 回。
const MAX_REDRIVE_ATTEMPTS = 3;
const REDRIVE_BACKOFF_MS = 250;

// 【補足】Hosted 側 Shell パブリッシャー本体。1 つの Hosted シェルレーン（Session）につき 1 つ生成される。
// コンストラクタ引数:
// - session: マネージドセッション（ジャーナルとセッションリソース）
// - resources: ツール結果用の永続リソースストア
// - assertWritable: このプロセスがまだ書き込み権を持っているか確認する関数（フェンシング）
// - childRuns / monitors: バックグラウンド実行の記録を管理するセッション（無ければバックグラウンド不可）
// - onNotification: Monitor の通知入力をコミットしたときに起床を促すコールバック
// token はワーカーからの HTTP 要求を認証するランダムなベアラートークン。
export class HostedShellPublisher {
  private readonly token = randomBytes(32).toString('base64url');
  private readonly captures = new Map<string, RegisteredCapture>();
  /** Phase 3b: the highest contiguous delivery sequence applied per run. （Phase 3b: 実行ごとに適用済みの、連続した配信シーケンス番号の最大値） */
  private readonly appliedThrough = new Map<string, number>();
  // 【補足】operations: 処理中の HTTP 要求の Promise 集合（quiesce / drain で完了を待つ）。
  // deliveryGate: holdDeliveries() が設定する、ライブ配信を一時停止させるゲート。
  private readonly operations = new Set<Promise<unknown>>();
  private deliveryGate: Promise<void> | undefined;
  private server?: Server;
  private descriptor?: ShellPublisherDescriptor;
  private closing = false;
  private lifecyclePrepared = false;
  private closePromise?: Promise<void>;

  constructor(
    private readonly session: ManagedSession,
    private readonly resources: DurableToolResultResourceStore,
    private readonly assertWritable: () => Promise<void>,
    private readonly childRuns?: HostedChildRunSession,
    private readonly monitors?: HostedMonitorSession,
    private readonly onNotification?: () => void,
  ) {}

  // 【補足】ライフサイクル準備済み（lifecyclePrepared）にする。true の間は Monitor の観測で
  // 通知入力（モデルを起床させる入力）を作らない（観測自体はコミットする）。
  // 呼び出し元: hosted-harness-session/lifecycle-routes.ts（ライフサイクル操作の処理中、
  // monitorWake を閉じた直後）。【推測】ライフサイクル処理中に新しい起床を生まないため。
  prepareLifecycle(): void {
    this.lifecyclePrepared = true;
  }

  // 【補足】HTTP サーバーを起動し、ワーカーに渡す接続情報（URL とトークン）を返す。2 回目以降は
  // 同じ記述子を返す。処理:
  // 1. Authorization: Bearer トークンを timingSafeEqual で定数時間比較（不一致は 401）
  // 2. 終了処理中なら 503
  // 3. JSON 本文を上限付きで解析（inflate: false で圧縮本文を拒否、strict で配列・オブジェクトのみ）
  // 4. handle() を実行し、成功なら結果の JSON、失敗なら 409 を返す（処理中 Promise は operations で追跡）
  // 5. 解析エラーなどは 4 引数のエラーハンドラー（Express の規約）で 400 にする
  // サーバーはループバック（127.0.0.1）のランダムポートで待ち受け、外部からは到達できない。
  // ヘッダー数・タイムアウトも小さく制限している。
  async start(): Promise<ShellPublisherDescriptor> {
    if (this.closing) throw new Error('Shell publisher is closed.');
    if (this.descriptor) return this.descriptor;
    const app = express();
    app.disable('x-powered-by');
    app.post(
      HOSTED_SHELL_PUBLISHER_PATH,
      (req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        const authorization = req.get('Authorization');
        const token = Buffer.from(
          authorization?.startsWith('Bearer ') ? authorization.slice(7) : '',
        );
        const expected = Buffer.from(this.token);
        if (
          token.length !== expected.length ||
          !timingSafeEqual(token, expected)
        ) {
          res.sendStatus(401);
          return;
        }
        if (this.closing) {
          res.sendStatus(503);
          return;
        }
        next();
      },
      express.json({
        limit: Math.max(
          SHELL_PUBLISHER_BODY_LIMIT,
          MANAGED_DELIVERY_REQUEST_LIMIT_BYTES,
        ),
        strict: true,
        inflate: false,
      }),
      (req, res) => {
        const operation = this.handle(req.body);
        this.operations.add(operation);
        void operation
          .then(
            (result) => res.json(result),
            () =>
              res.status(409).json({ code: 'hosted_shell_publication_failed' }),
          )
          .finally(() => this.operations.delete(operation));
      },
    );
    app.use(
      (
        _cause: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res.status(400).json({ code: 'hosted_shell_publication_invalid' });
      },
    );
    this.server = createServer(app);
    this.server.maxHeadersCount = 16;
    this.server.headersTimeout = 5_000;
    this.server.requestTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', resolve);
    });
    const port = (this.server.address() as AddressInfo).port;
    this.descriptor = {
      url: `http://127.0.0.1:${port}${HOSTED_SHELL_PUBLISHER_PATH}`,
      token: this.token,
    };
    return this.descriptor;
  }

  // 【補足】シェル実行 1 回分のキャプチャを登録する（ワーカーが prepare を呼ぶ前に必要）。
  // - 同じ executionCallId で同一内容（ダイジェスト一致）なら何もしない（冪等）、異なれば競合エラー
  // - バックグラウンドなら LocalShellStreamResultSession、フォアグラウンドなら
  //   ManagedShellResultSession を結果の永続化先として作る
  // - バックグラウンドかつ monitoring=true なら monitor_run、それ以外のバックグラウンドは child_run
  // structuredClone で要求を深いコピーし、呼び出し元による後からの変更の影響を受けないようにする。
  // 呼び出し元: hosted-workspace-tool-turn.ts（シェルツールの実行前）。
  register(
    request: BackgroundCaptureRequest,
    modelCallId: string,
    callerPromptId: string,
  ): void {
    if (this.closing)
      throw new Error('Shell publisher Runtime Session conflicts.');
    // Foreground guards how the model call fits the registering turn; a
    // background capture is admitted by its child_run record instead.
    // フォアグラウンドでは、モデルの呼び出しが登録元ターンに合っているかをここで守る。バックグラウンド
    // キャプチャは代わりに child_run 記録によって受け付けられる。
    if (
      request.capture.background !== true &&
      request.reference.sessionId !== callerPromptId
    )
      throw new Error('Shell publisher Runtime Session conflicts.');
    const id = request.capture.executionCallId;
    const previous = this.captures.get(id);
    if (previous) {
      if (
        previous.restored ||
        !previous.request ||
        managedToolDigest(previous.request) !== managedToolDigest(request) ||
        previous.modelCallId !== modelCallId
      )
        throw new Error('Shell publisher execution conflicts.');
      return;
    }
    const store = new ResourceToolResultSegmentStore(this.resources);
    const backgroundRequested =
      (request as BackgroundCaptureRequest).capture.background === true;
    if (backgroundRequested && this.childRuns === undefined) {
      throw new Error(
        'Background Shell capture was not registered with its orchestrator.',
      );
    }
    const monitoringRequested =
      backgroundRequested && request.capture.monitoring === true;
    if (monitoringRequested && this.monitors === undefined) {
      throw new Error(
        'Monitor capture was not registered with its orchestrator.',
      );
    }
    const admission = backgroundRequested
      ? new LocalShellStreamResultSession(
          this.session,
          store,
          request.capture.bindingGeneration,
          this.assertWritable,
          request.reference.sessionId,
          this.session.resources,
          monitoringRequested ? 'monitor_run' : 'child_run',
        )
      : new ManagedShellResultSession(
          this.session,
          store,
          request.capture.bindingGeneration,
          this.assertWritable,
          request.reference.sessionId,
          this.resources,
        );
    this.captures.set(id, {
      request: structuredClone(request),
      modelCallId,
      store,
      admission,
      offsets: { stdout: 0, stderr: 0 },
      ended: { stdout: false, stderr: false },
      ...(backgroundRequested
        ? {
            background: {
              lastManifest: null,
              recordDomain: monitoringRequested ? 'monitor_run' : 'child_run',
              remainder: '',
              decoder: new StringDecoder('utf8'),
            },
          }
        : {}),
    });
  }

  /**
   * Restores a reloaded background capture slot for Phase 3b re-attach and
   * staged-delivery drain without opening a new legacy stream session.
   *
   * 日本語
   * 再ロードされたバックグラウンドキャプチャのスロットを、Phase 3b の再アタッチとステージ済み配信の
   * 排出（drain）のために復元する。新しいレガシーのストリームセッションは開かない。
   * 【補足】呼び出し元: hosted-background-delivery-recovery.ts。
   */
  restoreBackgroundCapture(
    executionCallId: string,
    recordDomain: 'child_run' | 'monitor_run',
    lastManifest: ManagedSessionDurableRef | null = null,
  ): void {
    if (this.captures.has(executionCallId)) return;
    this.captures.set(executionCallId, {
      restored: true,
      store: new ResourceToolResultSegmentStore(this.resources),
      offsets: { stdout: 0, stderr: 0 },
      ended: { stdout: false, stderr: false },
      background: {
        lastManifest,
        recordDomain,
        remainder: '',
        decoder: new StringDecoder('utf8'),
      },
    });
  }

  /**
   * Holds incoming worker delivery pushes while re-attach drains staged rows,
   * so staged entries commit before live pushes without flipping back to held.
   *
   * 日本語
   * 再アタッチでステージ済みの行を排出している間、ワーカーから届くライブ配信のプッシュを保留する。
   * これにより、保留状態に戻ることなく、ステージ済みエントリがライブのプッシュより先にコミットされる。
   *
   * 【補足】戻り値はゲートを開放する関数。複数回呼ばれた場合は前のゲートに連結（chain）し、
   * すべてが開放されるまで applyDelivery() は待つ。`let release!: () => void` の `!` は
   * 「確実に代入される」ことをコンパイラに伝える明確な代入アサーション（Promise の executor 内で
   * 同期的に代入されるため安全）。
   */
  holdDeliveries(): () => void {
    let release!: () => void;
    const previous = this.deliveryGate;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous ? previous.then(() => current) : current;
    this.deliveryGate = chained;
    return () => {
      release();
      if (this.deliveryGate === chained) {
        this.deliveryGate = undefined;
      }
    };
  }

  // 【補足】実行ごとの適用済み配信シーケンス番号（ウォーターマーク）のスナップショットを返す。
  // 停止（suspension）時の切り離しで、どこまで適用したかを引き継ぐために使う
  // （hosted-background-delivery-recovery.ts）。
  appliedWatermarks(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.appliedThrough.entries());
  }

  // 【補足】Broker（中継）に溜まっていたステージ済み配信エントリを、実行ごとにシーケンス順で適用し、
  // 実行ごとに acknowledgeRun で ack する。手順:
  // 1. executionCallId ごとにグループ化し、deliverySeq で昇順ソート
  // 2. 適用済み番号以下はスキップ、飛び番があればエラー（連続性の保証）
  // 3. 適用後、observedRuns（他所で観測済みの ack 番号）でウォーターマークを前進させる
  // 呼び出し元: hosted-background-delivery-recovery.ts（再アタッチ時）。
  async applyStagedDeliveries(
    stagedEntries: readonly ManagedDeliveryEntry[],
    observedRuns: Readonly<Record<string, number>>,
    acknowledgeRun: (
      executionCallId: string,
      throughSeq: number,
    ) => Promise<void>,
  ): Promise<void> {
    const byRun = new Map<string, ManagedDeliveryEntry[]>();
    for (const entry of stagedEntries) {
      let group = byRun.get(entry.executionCallId);
      if (!group) {
        group = [];
        byRun.set(entry.executionCallId, group);
      }
      group.push(entry);
    }
    for (const [executionCallId, group] of byRun) {
      group.sort((a, b) => a.deliverySeq - b.deliverySeq);
      const capture = this.captures.get(executionCallId);
      if (!capture?.background) {
        throw new Error(
          'Staged delivery names an unregistered background capture: ' +
            executionCallId,
        );
      }
      let applied =
        this.appliedThrough.get(executionCallId) ?? group[0].deliverySeq - 1;
      for (const delivered of group) {
        if (delivered.deliverySeq <= applied) continue;
        if (delivered.deliverySeq !== applied + 1) {
          throw new Error('Staged delivery sequence is not contiguous.');
        }
        // The Broker stored a staged entry's resources itself and stripped
        // them from the row, so only the entry applies here.
        // Broker はステージ済みエントリのリソースを自分で保存して行から取り除いているので、
        // ここではエントリだけを適用する。
        await this.applyDeliveryEntry(capture, delivered, executionCallId);
        applied = delivered.deliverySeq;
        this.appliedThrough.set(executionCallId, applied);
      }
      await acknowledgeRun(executionCallId, applied);
    }
    for (const [executionCallId, acked] of Object.entries(observedRuns)) {
      if (acked > (this.appliedThrough.get(executionCallId) ?? 0)) {
        this.appliedThrough.set(executionCallId, acked);
      }
    }
  }

  // 【補足】ワーカーからの RPC 1 件を処理する（operation ごとに分岐）。publisherFields は
  // 本文が想定外のキーを持たないことを検証するヘルパー。
  private async handle(candidate: unknown): Promise<unknown> {
    const body = publisherObject(candidate);
    if (body['operation'] === 'prepare') {
      publisherFields(body, ['operation', 'request']);
      const request = publisherObject(body['request']);
      const capture = publisherObject(request['capture']);
      const entry = this.captures.get(String(capture['executionCallId']));
      if (
        !entry ||
        entry.restored ||
        !entry.request ||
        !entry.admission ||
        managedToolDigest(entry.request) !== managedToolDigest(request)
      )
        throw new Error('Unregistered Shell capture.');
      await entry.admission.assertWritable();
      // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。prepare の Promise を
      // 一度だけ作り、再要求でも同じ Promise を待つ（冪等）。
      if (entry.background) {
        const streamAdmission =
          entry.admission as LocalShellStreamResultSession;
        const prepared = (entry.prepared ??= streamAdmission.prepare(
          entry.request as BackgroundCaptureRequest,
        ));
        entry.sink = (await prepared).sink;
        entry.background.sink = entry.sink as LocalShellStreamCapture;
        entry.background.sink.onBrokenAnnounce = async () => {
          await this.advanceBackgroundManifest(
            entry,
            String(capture['executionCallId']),
          );
        };
        // The open manifest is what any reader sees before exit.
        // 開いたマニフェストは、プロセス終了前にどの読み手からも見える内容になる。
        await entry.background.sink.open();
        await this.advanceBackgroundManifest(
          entry,
          String(capture['executionCallId']),
        );
        return entry.sink.identity;
      }
      const foreground = entry.admission as ManagedShellResultSession;
      const prepared = (entry.prepared ??= foreground.prepare(
        entry.request,
        entry.modelCallId,
      ));
      entry.sink = (await prepared).sink;
      return entry.sink.identity;
    }
    if (body['operation'] === 'deliver') {
      return this.applyDelivery(body);
    }
    const id = body['executionCallId'];
    const entry = typeof id === 'string' ? this.captures.get(id) : undefined;
    if (!entry?.sink || !entry.admission)
      throw new Error('Shell capture was not prepared.');
    await entry.admission.assertWritable();
    const sink = entry.sink;
    // 【補足】write: base64 のバイト列を追記する。offset が現在位置と一致しない、終了済み、
    // 1 回 64 KiB 超、base64 が正規形でない等はキャプチャ失敗として扱う。
    // Monitor の stdout なら行単位でオブザーバーへ流す（fanMonitorLines）。
    if (body['operation'] === 'write') {
      publisherFields(body, [
        'operation',
        'executionCallId',
        'stream',
        'offset',
        'bytesBase64',
      ]);
      const stream = this.stream(body['stream']);
      if (
        entry.envelope ||
        entry.finalizing ||
        entry.ended[stream] ||
        body['offset'] !== entry.offsets[stream] ||
        typeof body['bytesBase64'] !== 'string'
      ) {
        sink.failCapture();
        throw new Error('Shell write conflicts.');
      }
      const bytes = Buffer.from(body['bytesBase64'], 'base64');
      if (
        !bytes.byteLength ||
        bytes.byteLength > 64 * 1024 ||
        bytes.toString('base64') !== body['bytesBase64']
      ) {
        sink.failCapture();
        throw new Error('Invalid Shell bytes.');
      }
      entry.offsets[stream] += bytes.byteLength;
      await sink.write(stream, bytes);
      try {
        await this.advanceBackgroundManifest(entry, String(id));
      } catch {
        // A record-side forward failure never poisons a byte that already
        // landed: the next edging write retries the forward. The tray's
        // settle arms keep their fail-stop, which is where integrity lives.
        // 記録側への転送失敗が、すでに書き込まれたバイトを汚すことはない: 次にマニフェストを進める
        // 書き込みが転送を再試行する。決着側の処理は fail-stop を保ち、整合性はそこで守られる。
      }
      if (
        entry.background?.recordDomain === 'monitor_run' &&
        stream === 'stdout'
      )
        this.fanMonitorLines(entry.background, bytes);
      return { accepted: true };
    }
    if (body['operation'] === 'finish') {
      publisherFields(body, [
        'operation',
        'executionCallId',
        'stream',
        'complete',
      ]);
      const stream = this.stream(body['stream']);
      if (
        typeof body['complete'] !== 'boolean' ||
        entry.finalizing ||
        entry.envelope
      )
        throw new Error('Invalid Shell finish.');
      entry.ended[stream] = true;
      await sink.finish(stream, body['complete']);
      try {
        await this.advanceBackgroundManifest(entry, String(id));
      } catch {
        // Same retry rule as the write op: the stream's durable seal
        // landed, the record forward retries on the next arm.
        // write 操作と同じ再試行ルール: ストリームの永続的な封印は済んでおり、記録への転送は
        // 次の機会に再試行される。
      }
      return { accepted: true };
    }
    if (body['operation'] === 'finalize') {
      publisherFields(body, [
        'operation',
        'executionCallId',
        'started',
        'failed',
        'process',
        'executionStatus',
        'responseParts',
        'previewTruncated',
        'error',
      ]);
      // 【補足】finalize: 進行中の finalize があればその Promise を返す（重複実行の防止）。
      if (entry.finalizing) return entry.finalizing;
      if (entry.background) {
        entry.finalizing = this.finalizeBackground(entry, body, String(id));
        try {
          entry.envelope = await entry.finalizing;
          entry.background.refusedBody = undefined;
        } catch (cause) {
          // A rejected finalize must never pin the capture: a retry after
          // the cause resolved reads a clean settle attempt, not this
          // permanent refusal. The refused body stays remembered too, so
          // the settle the record's state missed — a watch that ended
          // before its start receipt landed — completes on attach without
          // any client retry.
          // 拒否された finalize がキャプチャを固定してはならない: 原因が解消した後の再試行は、
          // この恒久的な拒否ではなく、まっさらな決着の試行として読まれる。拒否された本文も
          // 記憶しておくので、記録の状態が取りこぼした決着 — 開始の受領書が記録される前に終わった
          // 監視 — は、クライアントの再試行なしにアタッチ時に完了する。
          entry.finalizing = undefined;
          entry.background.refusedBody = body;
          const owner =
            entry.background.recordDomain === 'monitor_run'
              ? this.monitors?.record(String(id))
              : this.childRuns?.record(String(id));
          // An attached record that missed the final forward otherwise
          // strands forever: the worker finalizes once and drops the hold.
          // The same stash re-drives itself, bounded and drain-aware, so a
          // brief store outage cannot strand it either; a retry the client
          // or the attach path already owns guards this out.
          // 最後の転送を取りこぼしたアタッチ済みの記録は、そのままでは永久に取り残される: ワーカーは
          // 一度だけ finalize して保持を手放すからだ。同じ退避本文が上限付き・drain を意識した形で
          // 自己再駆動するので、ストアの短時間の停止でも取り残されない。クライアントやアタッチ処理が
          // すでに担っている再試行とは重複しないようガードされている。
          if (owner?.startReceiptRef) {
            entry.background.redriveAttempts = 1;
            this.scheduleRedrive(String(id), entry);
          }
          throw cause;
        }
        return entry.envelope;
      }
      entry.finalizing = this.finalize(entry, body);
      try {
        entry.envelope = await entry.finalizing;
      } catch (cause) {
        entry.finalizing = undefined;
        throw cause;
      }
      return entry.envelope;
    }
    if (body['operation'] === 'accept') {
      publisherFields(body, ['operation', 'executionCallId', 'envelope']);
      const envelope = parseToolResultEnvelope(body['envelope']);
      if (
        !entry.envelope ||
        JSON.stringify(envelope) !== JSON.stringify(entry.envelope)
      )
        throw new Error('Shell result changed.');
      // 【補足】accept: クライアントが受け取った結果エンベロープが確定済みのものと完全一致するか検証する。
      if (entry.background) {
        // The detached family: the exit commit lives on the record, so the
        // client acknowledges exactly the manifest it was shown, blocked.
        // 切り離された（バックグラウンド）系: 終了のコミットは記録側にあるので、クライアントは
        // 見せられたマニフェストそのものを、blocked として受理する。
        // 【補足】マニフェストが無い場合は、blocked の結果（outcome）をリソースとして公開して参照にする。
        const manifestRef =
          entry.envelope.capture?.manifest ?? entry.background.lastManifest;
        const outcomeRef =
          manifestRef ??
          (await this.session.resources.publish(
            'managed-tool-outcome',
            Buffer.from(
              JSON.stringify({
                schemaVersion: 1,
                decision: 'blocked',
                envelope,
                manifestRef: null,
              }),
            ),
          ));
        const receipt: LocalShellReceipt = {
          executionCallId: String(id),
          manifest: manifestRef,
          deliveryStatus: 'blocked',
          historyRevision: null,
          outcomeRef,
        };
        return receipt;
      }
      // 【補足】フォアグラウンドは結果セッションの accept() で永続的な受領書を得る。失敗時は
      // キャッシュを消して再試行可能にする。
      entry.accepting ??= (entry.admission as ManagedShellResultSession)
        .accept(sink.identity as ToolResultExpectedIdentity, envelope)
        .catch((cause: unknown) => {
          entry.accepting = undefined;
          throw cause;
        });
      return entry.accepting;
    }
    throw new Error('Unknown Shell publisher operation.');
  }

  // 【補足】ストリーム名の検証（stdout / stderr 以外は例外）。戻り値の型で絞り込まれる。
  private stream(value: unknown): 'stdout' | 'stderr' {
    if (value !== 'stdout' && value !== 'stderr')
      throw new Error('Invalid Shell stream.');
    return value;
  }

  // 【補足】フォアグラウンド実行の確定処理。
  // 1. 本文の型を検証し、failed ならキャプチャ失敗を記録
  // 2. started なら物理的な結果（終了コード・シグナル・プレビューのバイト数）を検証して sink に設定。
  //    終了していないストリームは失敗扱いで閉じる
  // 3. 未開始なら、物理結果や出力が無いことを確認して両ストリームを閉じる
  // 4. プレビュー（モデルに返す応答パーツ）を上限内に収め、sink.finalize で結果エンベロープを確定
  // 5. プレビューが切り詰められていれば previewTruncated を true にする
  // `entry.sink!` の `!` は非 null アサーション（prepare 済みが前提）。
  private async finalize(
    entry: RegisteredCapture,
    body: Record<string, unknown>,
  ): Promise<ToolResultEnvelope> {
    const sink = entry.sink!;
    if (
      typeof body['started'] !== 'boolean' ||
      typeof body['failed'] !== 'boolean' ||
      typeof body['previewTruncated'] !== 'boolean' ||
      !Array.isArray(body['responseParts'])
    )
      throw new Error('Invalid Shell finalization.');
    if (body['failed']) sink.failCapture();
    if (body['started']) {
      const physical = publisherFields(body['process'], [
        'exitCode',
        'signal',
        'previewBytes',
      ]);
      if (
        (physical['exitCode'] !== null &&
          !Number.isInteger(physical['exitCode'])) ||
        (physical['signal'] !== null &&
          !Number.isInteger(physical['signal'])) ||
        !Number.isSafeInteger(physical['previewBytes']) ||
        (physical['previewBytes'] as number) < 0 ||
        (physical['previewBytes'] as number) > 64 * 1024
      )
        throw new Error('Invalid Shell physical result.');
      sink.setStarted(1);
      sink.setProcessResult({
        exitCode: physical['exitCode'] as number | null,
        signal: physical['signal'] as number | null,
        rawOutput: Buffer.alloc(physical['previewBytes'] as number),
        output: '',
        error: null,
        aborted: body['executionStatus'] === 'cancelled',
        pid: undefined,
        executionMethod: 'child_process',
      });
      for (const stream of ['stdout', 'stderr'] as const) {
        if (!entry.ended[stream]) {
          sink.failCapture();
          await sink.finish(stream, false);
        }
      }
    } else {
      if (
        body['process'] !== null ||
        entry.offsets.stdout ||
        entry.offsets.stderr
      ) {
        throw new Error('Unstarted Shell has a physical result.');
      }
      await Promise.all([
        sink.finish('stdout', false),
        sink.finish('stderr', false),
      ]);
    }
    const preview = boundedShellPreview(body['responseParts']);
    const fields = parseToolResultEnvelope({
      executionStatus: body['started']
        ? body['executionStatus']
        : 'not_started',
      responseParts: preview,
      ...(body['error'] === null ? {} : { error: body['error'] }),
      capture: body['started']
        ? {
            captureStatus: 'unavailable',
            captureReason: 'storage_failed',
            manifest: null,
            previewTruncated: false,
            deliveryStatus: 'pending',
          }
        : null,
    });
    const envelope = await sink.finalize(
      fields.executionStatus as Exclude<
        ToolResultEnvelope['executionStatus'],
        'not_started'
      >,
      preview,
      fields.error,
    );
    return envelope.capture && body['previewTruncated']
      ? {
          ...envelope,
          capture: { ...envelope.capture, previewTruncated: true },
        }
      : envelope;
  }

  /**
   * Registers the monitor watch's observation loop behind one admitted
   * capture: lines the capture publishes land as its onLine, its final
   * end as onExit.
   *
   * 日本語
   * 受け付け済みのキャプチャ 1 件の背後に、Monitor 監視の観測ループを登録する: キャプチャが公開する
   * 各行は onLine に、最終的な終了は onExit に届く。
   * 【補足】呼び出し元: hosted-monitor-remote-executor.ts。
   */
  setMonitorObserver(
    executionCallId: string,
    observer: {
      readonly onLine: (line: string) => void;
      readonly onExit: (
        failed: boolean,
        stopRequested?: boolean,
      ) => Promise<void> | void;
    },
  ): void {
    const background = this.captures.get(executionCallId)?.background;
    if (!background || background.recordDomain !== 'monitor_run')
      throw new Error(
        `Monitor ${executionCallId} has no registered observation watch.`,
      );
    background.observer = observer;
    // Lines that arrived before the observation arm attached were kept in
    // the remainder rather than dropped; they replay here, in order.
    // 観測ループが接続される前に届いた行は捨てずに remainder に残してあるので、ここで順に再生する。
    if (background.remainder.length > 0) {
      this.fanMonitorLines(background, Buffer.alloc(0));
    }
  }

  /**
   * Forwards whole observation lines from the watch's durable stream to
   * the hosted loop. A StringDecoder keeps a multi-byte rune intact when
   * a chunk ends inside it; a blank line consumes no observation, exactly
   * like the Legacy emit path (the durable stream holds its bytes
   * regardless); the watch-side remainder survives across chunks, and the
   * Legacy partial-line cap is honored. Until an observer registers, the
   * decoded text accumulates in the remainder — the start-to-attach
   * window is small — so those lines replay instead of dying unseen.
   *
   * 日本語
   * 監視の永続ストリームから、完全な行単位の観測を Hosted のループへ転送する。StringDecoder は、
   * チャンクがマルチバイト文字の途中で終わっても文字を壊さない。空行はレガシーの emit 経路と同様に
   * 観測を消費しない（永続ストリームにはバイトがそのまま残る）。監視側の remainder はチャンクを
   * またいで保持され、レガシーの未完了行の上限も守る。オブザーバーが登録されるまでは、デコードした
   * テキストを remainder に溜める — 開始からアタッチまでの時間窓は短い — ので、その行は見られずに
   * 消えることなく再生される。
   */
  private fanMonitorLines(
    background: {
      remainder: string;
      decoder: StringDecoder;
      observer?: {
        onLine: (line: string) => void;
        onExit: (
          failed: boolean,
          stopRequested?: boolean,
        ) => Promise<void> | void;
      };
    },
    chunk: Buffer,
  ): void {
    background.remainder += background.decoder.write(chunk);
    const observer = background.observer;
    if (!observer) return;
    let at = background.remainder.indexOf('\n');
    while (at >= 0) {
      const line = background.remainder.slice(0, at);
      background.remainder = background.remainder.slice(at + 1);
      // A blank line consumes no observation, exactly like the Legacy
      // emit path; the durable stream already holds its bytes.
      // 空行はレガシーの emit 経路と同様に観測を消費しない。永続ストリームはすでにバイトを保持している。
      if (line.length > 0) observer.onLine(line);
      at = background.remainder.indexOf('\n');
    }
    if (background.remainder.length > 4096) {
      // The Legacy partial-line cap force-emits: the truncated prefix with
      // an ellipsis becomes one observation and the rest of the overlong
      // line is gone by design — never a silent clear that loses it all,
      // and never an observation for only some of it later.
      // レガシーの未完了行の上限（4096 文字）では強制的に出力する: 切り詰めた先頭部分に省略記号を
      // 付けて 1 件の観測とし、長すぎる行の残りは設計上捨てる — 全体を黙って消すことはしないし、
      // 後から一部だけを観測として出すこともしない。
      const truncated = background.remainder.slice(0, 4096) + '...';
      background.remainder = '';
      if (observer) observer.onLine(truncated);
      else background.remainder = truncated;
    }
  }

  /**
   * Forwards the latest published manifest revision of the background
   * capture to its record, always after the awaited write or finish that
   * edged the manifest and always only forward.
   *
   * 日本語
   * バックグラウンドキャプチャの最新の公開済みマニフェストのリビジョンを記録へ転送する。常に、
   * マニフェストを進めた write または finish の await の後に行い、常に前方向（新しい方）にだけ進める。
   */
  private async advanceBackgroundManifest(
    entry: RegisteredCapture,
    executionCallId: string,
  ): Promise<void> {
    const background = entry.background;
    if (!background?.sink) return;
    const current = background.sink.currentManifest;
    if (current && current !== background.lastManifest) {
      // The open manifest exists for readers from its first page on, but
      // the record quotes it only once a start receipt exists: output
      // before a start receipt is a parse-level refusal, never a commit.
      // 開いたマニフェストは最初のページから読み手に見えるが、記録がそれを参照するのは開始の受領書が
      // 存在してからだけ: 開始の受領書より前の出力は、解析レベルで拒否されるものであり、コミットではない。
      const owner =
        background.recordDomain === 'monitor_run'
          ? this.monitors?.record(executionCallId)
          : this.childRuns?.record(executionCallId);
      if (!owner) {
        throw new Error(
          `The ${background.recordDomain} record for ${executionCallId} is missing.`,
        );
      }
      if (owner.startReceiptRef === null) return;
      if (background.recordDomain === 'monitor_run') {
        if (!this.monitors) return;
        await this.monitors.advanceOutput(executionCallId, current);
      } else {
        if (!this.childRuns) return;
        await this.childRuns.advanceOutput(executionCallId, current);
      }
      // Advance mark comes last: a thrown forward is retried by the next
      // edging write with the same or a newer manifest — never latched
      // permanently ahead of the record.
      // 前進のマークは最後に付ける: 転送が例外になった場合、次にマニフェストを進める書き込みが
      // 同じかより新しいマニフェストで再試行する — 記録より先へ恒久的に進んだ状態に固定されることはない。
      background.lastManifest = current;
    }
  }

  /**
   * The background settle: seals the stream capture with the physical
   * evidence, rings the manifest forward one last time, then settles the
   * record with exactly that evidence — one evidence object, one exit
   * fact, named identically in the manifest and the record.
   *
   * 日本語
   * バックグラウンドの決着: 物理的な証拠（終了コード・シグナル）でストリームキャプチャを封印し、
   * 最後にもう一度マニフェストを前進させてから、まさにその証拠で記録を決着させる — 証拠オブジェクトは
   * 1 つ、終了の事実も 1 つで、マニフェストと記録で同一に示される。
   *
   * 【補足】決着の種類（child_run の場合）:
   * - 証拠なし（終了コードもシグナルも null）→ settleFailed（process_failed）
   * - プラットフォーム主導の停止 → requestStop + settleStopRequested
   * - それ以外 → settleExited（終了コード・シグナル付き）
   * monitor_run の場合はオブザーバーの onExit に任せるか、未接続なら残りの行を観測として
   * コミットしてから watch_failed / stop_requested / max_events / exited のいずれかで決着させる。
   */
  private async finalizeBackground(
    entry: RegisteredCapture,
    body: Record<string, unknown>,
    executionCallId: string,
  ): Promise<ToolResultEnvelope> {
    const background = entry.background!;
    const sink = background.sink!;
    if (
      typeof body['started'] !== 'boolean' ||
      typeof body['failed'] !== 'boolean' ||
      !Array.isArray(body['responseParts'])
    )
      throw new Error('Invalid Shell finalization.');
    if (body['failed']) sink.failCapture();
    let evidence: {
      readonly exitCode: number | null;
      readonly exitSignal: string | null;
    } | null = null;
    // A8 (#13856): the platform asked for this stop (a drain's terminate,
    // a Session close, a worker close) — never a natural exit.
    // A8（#13856）: プラットフォームがこの停止を要求した（drain の終了指示、Session の終了、
    // ワーカーの終了）— 自然な終了ではない。
    let stopRequested = false;
    if (body['started']) {
      // The A8 marker rides the process block as the one optional key: the
      // field set stays closed, but its absence is a natural exit (the
      // worker always sends it; older fixtures may not).
      // A8 のマーカーは process ブロックの唯一の任意キーとして載る: フィールド集合は閉じたままだが、
      // それが無ければ自然な終了とみなす（ワーカーは常に送るが、古いテストデータは送らないことがある）。
      const physical = publisherObject(body['process']);
      for (const key of Object.keys(physical)) {
        if (
          !['exitCode', 'signal', 'previewBytes', 'stopRequested'].includes(key)
        )
          throw new Error('Invalid Shell physical result.');
      }
      if (
        (physical['exitCode'] !== null &&
          !Number.isInteger(physical['exitCode'])) ||
        (physical['signal'] !== null && !Number.isInteger(physical['signal']))
      ) {
        throw new Error('Invalid Shell physical result.');
      }
      if (
        physical['stopRequested'] !== undefined &&
        typeof physical['stopRequested'] !== 'boolean'
      ) {
        throw new Error('Invalid Shell physical result.');
      }
      stopRequested = physical['stopRequested'] === true;
      evidence = {
        exitCode: physical['exitCode'] as number | null,
        exitSignal: physicalSignalName(physical['signal'] as number | null),
      };
      // A null pair is no evidence at all: the worker's end-without-proof
      // path reports exactly that, and settling it as an exit would either
      // be refused by the record or would record an exit nothing proved.
      // null の組は証拠が全く無いことを意味する: ワーカーの「証明なしの終了」経路はまさにそれを報告し、
      // それを終了として決着させると、記録に拒否されるか、何も証明していない終了を記録してしまう。
      if (evidence.exitCode === null && evidence.exitSignal === null) {
        evidence = null;
      }
      sink.setStarted(1);
      sink.setProcessResult({
        exitCode: physical['exitCode'] as number | null,
        signal: physical['signal'] as number | null,
      });
    } else {
      if (
        body['process'] !== null ||
        entry.offsets.stdout ||
        entry.offsets.stderr
      ) {
        throw new Error('Unstarted Shell has a physical result.');
      }
    }
    const executionStatus = body['executionStatus'];
    if (
      executionStatus !== 'success' &&
      executionStatus !== 'error' &&
      executionStatus !== 'cancelled'
    ) {
      throw new Error('Invalid Shell execution status.');
    }
    const envelope = await sink.finalize(
      executionStatus,
      body['responseParts'] as readonly unknown[],
      (body['error'] as
        | { readonly message: string; readonly type?: string }
        | null
        | undefined) ?? undefined,
    );
    await this.advanceBackgroundManifest(entry, executionCallId);
    const observer =
      background.recordDomain === 'monitor_run'
        ? background.observer
        : undefined;
    if (background.recordDomain === 'monitor_run') {
      background.remainder += background.decoder.end();
    }
    if (observer && background.remainder.length > 0) {
      observer.onLine(background.remainder);
      background.remainder = '';
    }
    if (background.recordDomain === 'monitor_run') {
      const exit = observer?.onExit(evidence === null, stopRequested);
      if (exit !== undefined) {
        // An observed capture's loop owns the terminal settle: flush →
        // settle lands inside this one chain, so the last window is
        // committed before anything can settle the record, and its
        // commit failures surface here instead of dying in the void.
        // 観測されているキャプチャでは、ループが最終的な決着を担う: flush → settle がこの 1 本の
        // チェーンの中で行われるので、最後の時間窓は記録を決着させる前にコミットされ、そのコミット失敗も
        // 闇に消えずにここで表面化する。
        await exit;
      } else if (this.monitors) {
        // An end whose observation arm never attached still commits the
        // tail its stream already decoded: the final window lands as its
        // own observation revision with its own wake input, and only then
        // does the record settle. An empty end takes no observation, as
        // the Legacy emit-at-zero shape held.
        // 観測ループが接続されなかった終了でも、ストリームがすでにデコードした末尾はコミットする:
        // 最後の時間窓は独自の起床入力を持つ独自の観測リビジョンとして記録され、その後で記録が決着する。
        // 空の終了は観測を取らない（レガシーの emit-at-zero の形と同じ）。
        const record = this.monitors.record(executionCallId);
        if (record === undefined) {
          throw new Error(
            `The monitor_run record for ${executionCallId} is missing.`,
          );
        }
        // A parked record's observation period already ended (its quota or
        // idle window passed the stop unproven): the capture tail that
        // follows is not a new observation, and committing it would be
        // refused as an over-quota or illegal-successor revision ahead of the
        // settle. The real exit evidence settles the parked record directly
        // (#13856 R1-55).
        // 停車（parked）中の記録は観測期間がすでに終わっている（クォータまたはアイドル時間窓が、
        // 未証明の停止を越えて過ぎた）: それに続くキャプチャの末尾は新しい観測ではなく、コミットすると
        // 決着より先にクォータ超過または不正な後続リビジョンとして拒否される。実際の終了証拠で、
        // 停車中の記録を直接決着させる（#13856 R1-55）。
        if (record.run.state === 'recovery_blocked') {
          if (evidence !== null) {
            if (stopRequested) {
              await this.monitors.settleStopRequested(executionCallId);
            } else {
              await this.monitors.settleQuiet(executionCallId, 'exited');
            }
          }
          // An unproven end over a parked watch changes nothing: the park
          // already recorded runtime_lost.
          // 停車中の監視に対する未証明の終了は何も変えない: 停車時にすでに runtime_lost が記録されている。
          return envelope;
        }
        const windowLines = background.remainder
          .split('\n')
          .filter((line) => line.length > 0);
        if (windowLines.length > 0) {
          const args = JSON.parse(
            (
              await this.monitors.resourceStore.read(record.commandRef)
            ).toString('utf8'),
          ) as Record<string, unknown>;
          const description =
            typeof args['description'] === 'string' &&
            args['description'].trim()
              ? (args['description'] as string)
              : typeof args['command'] === 'string'
                ? (args['command'] as string)
                : executionCallId;
          const input = this.lifecyclePrepared
            ? undefined
            : await buildMonitorNotificationInput({
                monitorId: executionCallId,
                toolUseId: record.run.executionCallId,
                description,
                sequence: record.observationSequence + 1,
                lines: windowLines,
                resourceStore: this.monitors.resourceStore,
              });
          await this.monitors.observe(
            executionCallId,
            { lines: windowLines },
            input && !this.lifecyclePrepared ? { input } : undefined,
          );
          // Consume the tail only once its observation committed: a refused
          // commit (the record is not attached yet) keeps the lines for the
          // retry that settles this watch after the start receipt lands.
          // 末尾は、その観測がコミットされてから初めて消費する: コミットが拒否された場合（記録がまだ
          // アタッチされていない）、開始の受領書が記録された後にこの監視を決着させる再試行のために
          // 行を残しておく。
          background.remainder = '';
          if (input && !this.lifecyclePrepared) this.onNotification?.();
        }
        const last =
          windowLines.length > 0
            ? record.observationSequence + 1
            : record.observationSequence;
        if (evidence === null) {
          // An unproven end is a failure, marked or not — the marker can
          // never mint a stop nobody proved (the shell lane's
          // process_failed is the same rule).
          // 未証明の終了は、マーカーの有無にかかわらず失敗である — マーカーが誰も証明していない停止を
          // 作り出すことは決してない（シェル側の process_failed も同じルール）。
          await this.monitors.settleFailed(executionCallId, {
            stopReason: 'watch_failed',
            started: true,
          });
        } else if (stopRequested) {
          // A platform stop is the fact the model needs, ahead of the
          // quiet reasons the same end could also claim (#13856 A8).
          // プラットフォームによる停止はモデルが知る必要のある事実なので、同じ終了が主張しうる
          // 静かな理由（exited / max_events）より優先する（#13856 A8）。
          await this.monitors.settleStopRequested(executionCallId);
        } else if (last >= record.maxEvents) {
          await this.monitors.settleQuiet(executionCallId, 'max_events');
        } else {
          await this.monitors.settleQuiet(executionCallId, 'exited');
        }
      } else {
        // A monitor_run capture is admitted only where its Session record
        // exists, so a finalize without the Session handle can never
        // settle it — refuse loudly rather than skipping the settle.
        // monitor_run のキャプチャは Session 記録が存在する場所でしか受け付けられないので、Session の
        // ハンドル無しの finalize がそれを決着させることは決してできない — 決着を黙って飛ばすのではなく
        // 明示的に拒否する。
        throw new Error(
          `The monitor_run record for ${executionCallId} has no monitor session to settle it.`,
        );
      }
      return envelope;
    }
    if (evidence === null) {
      // The record proves the process started; without physical facts the
      // finalize path never reports an exit either.
      // 記録はプロセスが開始したことを証明している。物理的な事実が無ければ、finalize の経路も
      // 終了を報告することはない。
      await this.childRuns?.settleFailed(executionCallId, {
        stopReason: 'process_failed',
        started: true,
      });
    } else if (stopRequested) {
      // A8 (#13856): a platform-driven stop projects as a requested stop,
      // not a bare exit — the contract takes the request revision first.
      // A8（#13856）: プラットフォーム主導の停止は、単なる終了ではなく要求された停止として投影する —
      // 契約上、まず停止要求のリビジョンを記録する。
      await this.childRuns?.requestStop(executionCallId);
      await this.childRuns?.settleStopRequested(executionCallId);
    } else {
      await this.childRuns?.settleExited(executionCallId, evidence);
    }
    return envelope;
  }

  // 【補足】フォアグラウンド実行について、配信されたエンベロープが確定済みのものと一致することを
  // 確認し（deliveryStatus を pending に戻して比較）、永続化済みの受領書を返す。
  // 呼び出し元: hosted-workspace-tool-turn.ts。
  async receipt(
    executionCallId: string,
    deliveredEnvelope: ToolResultEnvelope,
  ): Promise<LocalShellReceipt> {
    const entry = this.captures.get(executionCallId);
    if (!entry?.sink || !entry.envelope || !deliveredEnvelope.capture)
      throw new Error('Shell has no admitted result.');
    const pending = parseToolResultEnvelope({
      ...deliveredEnvelope,
      capture: { ...deliveredEnvelope.capture, deliveryStatus: 'pending' },
    });
    if (JSON.stringify(pending) !== JSON.stringify(entry.envelope))
      throw new Error('Delivered Shell result conflicts.');
    const receipt = await (
      entry.admission as ManagedShellResultSession
    ).recorded((entry.sink as LocalShellResultCapture).identity);
    if (
      !receipt ||
      receipt.deliveryStatus !== deliveredEnvelope.capture.deliveryStatus
    )
      throw new Error('Shell result has no matching durable receipt.');
    return receipt;
  }

  /**
   * Re-drives a finalize the record's pre-attach state refused. The
   * refused body stays on the entry, and once the record carries its start
   * receipt the exact same chain — manifest advance, tail observation,
   * record settle — completes without any client retry. A retry the client
   * already drives owns the attempt and is never duplicated here.
   *
   * 日本語
   * 記録のアタッチ前の状態によって拒否された finalize を再駆動する。拒否された本文はエントリに残っており、
   * 記録が開始の受領書を持った時点で、まったく同じチェーン — マニフェストの前進、末尾の観測、記録の
   * 決着 — がクライアントの再試行なしに完了する。クライアントがすでに駆動している再試行はその試行を
   * 担っており、ここで重複させることはない。
   * 【補足】呼び出し元: hosted-workspace-tool-turn.ts（記録のアタッチ後）、scheduleRedrive()。
   */
  async settleAttached(executionCallId: string): Promise<void> {
    const entry = this.captures.get(executionCallId);
    const background = entry?.background;
    const body = background?.refusedBody;
    if (!entry || !background || body === undefined) return;
    if (entry.finalizing) return;
    if (background.redrive !== undefined) {
      clearTimeout(background.redrive);
      background.redrive = undefined;
    }
    background.redriveAttempts = undefined;
    background.refusedBody = undefined;
    entry.finalizing = this.finalizeBackground(entry, body, executionCallId);
    try {
      entry.envelope = await entry.finalizing;
    } catch (cause) {
      entry.finalizing = undefined;
      background.refusedBody ??= body;
      throw cause;
    }
  }

  // 【補足】settleAttached() をタイマーで再試行する。失敗し、まだ拒否本文が残っていて上限未満なら
  // 次の試行を予約する。実行中の試行は redriveInFlight に保持され、quiesce / drain で待たれる。
  // unref でタイマーがプロセス終了を妨げないようにする。
  private scheduleRedrive(executionCallId: string, entry: RegisteredCapture) {
    const background = entry.background;
    if (!background || background.redrive !== undefined) return;
    const attempt = background.redriveAttempts ?? 1;
    const redrive = setTimeout(
      () => {
        background.redrive = undefined;
        background.redriveInFlight = this.settleAttached(executionCallId)
          .then(() => undefined)
          .catch(() => {
            if (
              background.refusedBody !== undefined &&
              attempt < MAX_REDRIVE_ATTEMPTS
            ) {
              background.redriveAttempts = attempt + 1;
              this.scheduleRedrive(executionCallId, entry);
            }
          })
          .finally(() => {
            background.redriveInFlight = undefined;
          });
      },
      (attempt - 1) * REDRIVE_BACKOFF_MS,
    );
    if (typeof redrive.unref === 'function') redrive.unref();
    background.redrive = redrive;
  }

  /**
   * Phase 3b: applies a batch of worker-owned delivery entries in order.
   * Each entry carries the complete resources it introduces; the applier
   * publishes them idempotently, then advances or settles the record exactly
   * as the resident capture path does. A gap is refused; the worker re-sends
   * from its oldest unacknowledged entry.
   *
   * 日本語
   * Phase 3b: ワーカー所有の配信エントリのバッチを順に適用する。各エントリは自分が導入するリソースを
   * 完全な形で運んでおり、適用側はそれを冪等に公開してから、常駐キャプチャ経路と全く同じように記録を
   * 前進または決着させる。飛び番は拒否され、ワーカーは未 ack の最古のエントリから再送する。
   * 【補足】holdDeliveries() のゲートがあれば開放されるまで待つ。戻り値は適用済み番号と、
   * 終端エントリを適用した場合の受領書。
   */
  private async applyDelivery(body: Record<string, unknown>): Promise<unknown> {
    if (this.deliveryGate) {
      await this.deliveryGate;
    }
    publisherFields(body, ['operation', 'executionCallId', 'entries']);
    const executionCallId = String(body['executionCallId']);
    const entry = this.captures.get(executionCallId);
    if (!entry?.background) {
      throw new Error('Delivery names an unregistered background capture.');
    }
    if (!Array.isArray(body['entries']) || body['entries'].length === 0) {
      throw new Error('Delivery batch is empty.');
    }
    const entries = body['entries'].map(parseManagedDeliveryEntry);
    let applied = this.appliedThrough.get(executionCallId) ?? 0;
    let receipt: LocalShellReceipt | undefined;
    for (const delivered of entries) {
      if (delivered.executionCallId !== executionCallId) {
        throw new Error('Delivery entry names another execution.');
      }
      if (delivered.deliverySeq <= applied) continue; // already applied （適用済み）
      if (delivered.deliverySeq !== applied + 1) {
        throw new Error('Delivery sequence is not contiguous.');
      }
      await this.publishDeliveryResources(delivered);
      receipt = await this.applyDeliveryEntry(
        entry,
        delivered,
        executionCallId,
      );
      applied = delivered.deliverySeq;
      this.appliedThrough.set(executionCallId, applied);
    }
    return {
      appliedThrough: applied,
      ...(receipt ? { receipt } : {}),
    };
  }

  private async publishDeliveryResources(
    entry: ManagedDeliveryEntry,
  ): Promise<void> {
    for (const resource of entry.resources) {
      const bytes = Buffer.from(resource.bytesBase64, 'base64');
      // The tool-result store only admits the capture kinds; an observation's
      // notification resources belong to the session store, under the same
      // worker-minted ids the staged drain path already preserves.
      // ツール結果ストアはキャプチャ系の種類（kind）しか受け付けない。観測の通知リソースは、ステージ済み
      // 排出経路がすでに保持しているのと同じワーカー発行の ID のまま、セッションストアに属する。
      if (
        Object.hasOwn(HOSTED_TOOL_RESULT_RESOURCE_LIMITS, resource.ref.kind)
      ) {
        await this.resources.publish(
          resource.ref.kind,
          bytes,
          resource.ref.resourceId,
        );
      } else {
        await this.session.resources.publish(
          resource.ref.kind,
          bytes,
          resource.ref.resourceId,
        );
      }
    }
  }

  // 【補足】配信エントリ 1 件を記録へ適用する。種類（kind）ごとの処理:
  // - output: マニフェストを前進させる（開始受領書が無い・決着済み・既に同等以上なら何もしない）
  // - observation: Monitor の観測を 1 件コミットし、通知があれば起床入力も登録する
  //   （観測シーケンスは連番であることを検証）
  // - terminal（それ以外）: 最終マニフェストを前進させ、証拠に応じて記録を決着させて受領書を返す。
  //   既に決着済みなら決着はせずに受領書だけを返す（ack 前に前回コミットされていた場合の冪等性）
  private async applyDeliveryEntry(
    entry: RegisteredCapture,
    delivered: ManagedDeliveryEntry,
    executionCallId: string,
  ): Promise<LocalShellReceipt | undefined> {
    const background = entry.background!;
    const domain = background.recordDomain;
    const owner =
      domain === 'monitor_run'
        ? this.monitors?.record(executionCallId)
        : this.childRuns?.record(executionCallId);
    if (!owner) {
      throw new Error(
        `The ${domain} record for ${executionCallId} is missing.`,
      );
    }
    if (delivered.kind === 'output') {
      if (owner.startReceiptRef === null || owner.run.execution === 'settled') {
        return undefined;
      }
      if (
        owner.outputRef !== null &&
        (await this.manifestRevisionAtLeast(
          owner.outputRef,
          delivered.manifestRevision,
        ))
      ) {
        background.lastManifest = owner.outputRef;
        return undefined;
      }
      if (domain === 'monitor_run') {
        await this.monitors!.advanceOutput(
          executionCallId,
          delivered.manifestRef,
        );
      } else {
        await this.childRuns!.advanceOutput(
          executionCallId,
          delivered.manifestRef,
        );
      }
      background.lastManifest = delivered.manifestRef;
      return undefined;
    }
    if (delivered.kind === 'observation') {
      if (domain !== 'monitor_run' || !this.monitors) {
        throw new Error('Observation delivery requires a monitor_run record.');
      }
      if (owner.run.execution === 'settled') {
        return undefined;
      }
      const currentSeq = (owner as { observationSequence: number })
        .observationSequence;
      if (delivered.sequence <= currentSeq) {
        return undefined;
      }
      if (delivered.sequence !== currentSeq + 1) {
        throw new Error('Observation sequence is not contiguous.');
      }
      const input: ManagedSessionInputRequest | undefined =
        delivered.notification && !this.lifecyclePrepared
          ? {
              inputId: delivered.notification.inputId,
              turnId: delivered.notification.turnId,
              source: 'monitor',
              contentRef: delivered.notification.contentRef,
              admissionRef: delivered.notification.admissionRef,
              deadline: null,
              wakeReason: 'input',
            }
          : undefined;
      await this.monitors.observe(
        executionCallId,
        { lines: delivered.lines },
        input ? { input } : undefined,
      );
      if (input) this.onNotification?.();
      return undefined;
    }
    // terminal: advance the final manifest, then settle the record (idempotent
    // if an earlier attempt committed before acknowledging).
    // 終端: 最終マニフェストを前進させてから記録を決着させる（以前の試行が ack 前にコミット済みなら冪等）。
    if (
      delivered.manifestRef &&
      owner.startReceiptRef !== null &&
      owner.run.execution !== 'settled'
    ) {
      const targetManifest = parseToolResultManifest(
        JSON.parse(
          (await this.resources.read(delivered.manifestRef)).toString('utf8'),
        ),
      );
      const alreadyAdvanced =
        owner.outputRef !== null &&
        (await this.manifestRevisionAtLeast(
          owner.outputRef,
          targetManifest.revision,
        ));
      if (!alreadyAdvanced) {
        if (domain === 'monitor_run') {
          await this.monitors!.advanceOutput(
            executionCallId,
            delivered.manifestRef,
          );
        } else {
          await this.childRuns!.advanceOutput(
            executionCallId,
            delivered.manifestRef,
          );
        }
      }
      background.lastManifest = delivered.manifestRef;
    }
    entry.envelope = delivered.envelope;
    if (owner.run.execution === 'settled') {
      const settledRef =
        delivered.manifestRef ?? owner.outputRef ?? background.lastManifest;
      return {
        executionCallId,
        manifest: settledRef,
        deliveryStatus: 'blocked',
        historyRevision: null,
        outcomeRef:
          settledRef ??
          (await this.session.resources.publish(
            'managed-tool-outcome',
            Buffer.from(
              JSON.stringify({
                schemaVersion: 1,
                decision: 'blocked',
                envelope: delivered.envelope,
                manifestRef: null,
              }),
            ),
          )),
      };
    }
    if (domain === 'monitor_run') {
      if (!this.monitors) {
        throw new Error(
          `The monitor_run record for ${executionCallId} has no session.`,
        );
      }
      const record = this.monitors.record(executionCallId);
      if (record?.run.state === 'recovery_blocked') {
        if (delivered.evidence !== null) {
          if (delivered.stopRequested) {
            await this.monitors.settleStopRequested(executionCallId);
          } else {
            await this.monitors.settleQuiet(executionCallId, 'exited');
          }
        }
      } else if (delivered.evidence === null) {
        await this.monitors.settleFailed(executionCallId, {
          stopReason: 'watch_failed',
          started: true,
        });
      } else if (delivered.stopRequested) {
        await this.monitors.settleStopRequested(executionCallId);
      } else {
        await this.monitors.settleQuiet(
          executionCallId,
          delivered.monitorStopReason ?? 'exited',
        );
      }
    } else if (delivered.evidence === null) {
      await this.childRuns?.settleFailed(executionCallId, {
        stopReason: 'process_failed',
        started: true,
      });
    } else if (delivered.stopRequested) {
      await this.childRuns?.requestStop(executionCallId);
      await this.childRuns?.settleStopRequested(executionCallId);
    } else {
      await this.childRuns?.settleExited(executionCallId, delivered.evidence);
    }
    const manifestRef = delivered.manifestRef ?? background.lastManifest;
    return {
      executionCallId,
      manifest: manifestRef,
      deliveryStatus: 'blocked',
      historyRevision: null,
      outcomeRef:
        manifestRef ??
        (await this.session.resources.publish(
          'managed-tool-outcome',
          Buffer.from(
            JSON.stringify({
              schemaVersion: 1,
              decision: 'blocked',
              envelope: delivered.envelope,
              manifestRef: null,
            }),
          ),
        )),
    };
  }

  // 【補足】参照先マニフェストのリビジョンが指定値以上か（前進済みかの判定）。
  private async manifestRevisionAtLeast(
    ref: ManagedSessionDurableRef,
    revision: number,
  ): Promise<boolean> {
    const manifest = parseToolResultManifest(
      JSON.parse((await this.resources.read(ref)).toString('utf8')),
    );
    return manifest.revision >= revision;
  }

  /**
   * Waits for the deliveries already in flight without closing the listener,
   * so a suspension detach can carry the final applied watermark (§4.9).
   * Deliberately one bounded round, not a wait for silence: a loud Shell
   * keeps pushing while it is attached, and a push that lands after this
   * snapshot is either applied before the close or refused and re-sent.
   *
   * 日本語
   * リスナーは閉じずに、すでに実行中の配信の完了を待つ。これにより停止（suspension）時の切り離しで
   * 最終的な適用済みウォーターマークを引き継げる（§4.9）。意図的に「静かになるまで待つ」のではなく
   * 上限のある 1 回だけの待機にしている: 出力の多い Shell はアタッチ中ずっとプッシュし続けるし、
   * このスナップショットの後に届いたプッシュは、終了前に適用されるか、拒否されて再送されるかのどちらかだ。
   * 【補足】呼び出し元: hosted-background-delivery-recovery.ts。
   */
  async quiesce(): Promise<void> {
    await Promise.allSettled([...this.operations]);
    await Promise.allSettled(
      [...this.captures.values()].map(
        (entry) => entry.background?.redriveInFlight,
      ),
    );
  }

  // 【補足】終了処理。複数回呼ばれても drain() は 1 回だけ実行され、同じ Promise を返す。
  close(): Promise<void> {
    return (this.closePromise ??= this.drain());
  }

  // 【補足】終了処理本体: 新規要求を拒否 → HTTP サーバーを閉じる → 処理中の要求を待つ →
  // 再駆動の試行が無くなるまで待つ → タイマーを解除 → 全キャプチャのストアを閉じる。
  private async drain(): Promise<void> {
    this.closing = true;
    if (this.server) {
      await new Promise<void>((resolve, reject) =>
        this.server!.close((error) => (error ? reject(error) : resolve())),
      );
    }
    await Promise.allSettled([...this.operations]);
    // The stranded-write fail stop stands, but a re-drive already on its
    // way lands inside the drain: no close answers ahead of it either. A
    // backoff timer armed before the close may fire while these waits run
    // and start its own in-flight attempt behind the first snapshot, so
    // the drain keeps collecting until a whole round shows no in-flight
    // attempt anywhere. Each attempt's own finally clears its slot before
    // allSettled settles the observed promise, so a quiet round is exact.
    // 取り残された書き込みに対する fail-stop はそのままだが、すでに向かっている再駆動は drain の中で
    // 着地する: それより先に close が応答することもない。close 前に設定されたバックオフのタイマーは、
    // これらの待機中に発火して最初のスナップショットの後ろで自分の試行を始めるかもしれないので、drain は
    // どこにも実行中の試行が無い 1 周を確認するまで収集を続ける。各試行の finally は、allSettled が
    // 観測した Promise を決着させる前に自分のスロットを空けるので、静かな 1 周は正確である。
    for (;;) {
      await Promise.allSettled(
        [...this.captures.values()].map(
          (entry) => entry.background?.redriveInFlight,
        ),
      );
      if (
        [...this.captures.values()].every(
          (entry) => entry.background?.redriveInFlight === undefined,
        )
      )
        break;
    }
    for (const entry of this.captures.values()) {
      if (entry.background?.redrive) clearTimeout(entry.background.redrive);
    }
    // The publisher closes only at the Session's ordered close, after the
    // last finalization landed (or accurately did not), so every capture
    // store closes here — background families included.
    // パブリッシャーが閉じるのは Session の順序立った終了処理のときだけで、それは最後の finalize が
    // 着地した（あるいは正確に着地しなかった）後なので、ここですべてのキャプチャのストアを閉じる
    // — バックグラウンド系も含めて。
    await Promise.all(
      [...this.captures.values()].map((entry) => entry.store.close()),
    );
  }
}

// 【補足】シグナル番号（例: 15）を名前（例: 'SIGTERM'）に変換する。os.constants.signals の
// 逆引き。見つからなければ null。`?.[0]` は find の結果が undefined のときに安全に要素アクセスする書き方。
function physicalSignalName(value: number | null): string | null {
  if (value === null) return null;
  return (
    Object.entries(constants.signals).find(
      ([name, number]) => name.startsWith('SIG') && number === value,
    )?.[0] ?? null
  );
}
