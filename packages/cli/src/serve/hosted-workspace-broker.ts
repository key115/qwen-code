/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness（qwen serve 側でセッションを処理するデーモン）から
// Runtime Broker（ツールを実際に実行するワークスペース実行環境を仲介するサービス。Java 側
// packages/managed-agent-server が提供）への HTTP クライアント。1 つの Hosted セッション
// （harnessSessionId）と、それに対応する Runtime セッション（runtimeSessionId）の組ごとに
// HostedWorkspaceBroker インスタンスを作り、次の操作を `/internal/runtime-broker/v1/...` に送る。
// - Runtime セッションのリース獲得（acquire）・解放（release / releaseMount）・能力（capability）解決
// - ツール実行の 2 段階プロトコル: prepare（予約。冪等キー付き）→ execute（開始＋ポーリングで結果待ち）
//   → acknowledge（結果を永続化した後の受領通知）。Tool v3 用の prepareV3/executeV3/acknowledgeV3 もある
// - MCP・フック・モニター・拡張・スキルの制御操作、ファイル履歴、Workspace コンテキストの読み取り
// - 応答の検証（プロトコル版・セッション ID の一致・サイズ上限）と、拒否応答の型付き例外化
// 主な利用元: hosted-harness-session/session-open.ts・turn.ts・lifecycle-routes.ts（生成と
// ライフサイクル）、hosted-workspace-tool-turn.ts（ツール実行）、hosted-runtime-recovery.ts（復旧）。
// 関連設計書: docs/design/workspace-execution-mount-recovery-block-release.md ほか
// docs/design/*runtime-broker*.md。
import {
  parseManagedDeliveryEntry,
  type ManagedDeliveryEntry,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-delivery-entry.js';
import {
  parseManagedRuntimeProviderResult,
  type ManagedWorkspaceContextFile,
} from './managed-runtime-provider-protocol.js';
import type {
  RawFileHistoryOperation,
  HostedFileHistoryState,
} from './hosted-file-history-protocol.js';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ManagedSessionKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type {
  ToolResultCapture,
  ToolResultEnvelope,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import { parseToolResultEnvelope } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import type { LocalShellReceipt } from '@qwen-code/qwen-code-core/managed-runtime/local-shell-result-session.js';
import type { ManagedToolResultPayload } from './managed-runtime-tool-executor.js';
import {
  parseManagedToolMeasurements,
  type ManagedToolMeasurements,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-measurements.js';
import { resolveManagedRuntimeBrokerBaseUrl } from './managed-runtime-broker-url.js';
import {
  WORKSPACE_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_CAPABILITY_DIGEST,
  MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST,
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  isMeasuredWorkspaceCapability,
} from './managed-workspace-activation.js';
import type {
  ManagedMcpControl,
  ManagedMcpOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  parseHostedMcpServers,
  type HostedMcpServerPin,
} from './hosted-mcp-definitions.js';

// 【補足】Broker が公開している MCP サーバー定義。ピン（serverId・serverRevision 等）に、
// 接続方式（transport）を加えたもの。mcpDefinitions() が返す。
export interface HostedPublishedMcpServer extends HostedMcpServerPin {
  readonly transport: 'stdio' | 'streamable-http' | 'sse';
}

import type {
  ManagedHookControl,
  ManagedHookOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import type {
  ManagedMonitorControl,
  ManagedMonitorOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-monitor-protocol.js';
import type { ManagedExtensionRuntimeControl } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import type { ManagedRuntimeSkillControl } from './managed-runtime-skill-source.js';
import {
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';
import type { ManagedSessionLifecycleAuthority } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';

// 【補足】Broker クライアントの接続設定。baseUrl は Broker の URL、token は Bearer 認証トークン。
// lifecycleAuthority は、セッションのライフサイクル操作（close/archive 等）中であればその操作 ID と
// クレーム世代を返す関数で、request() が X-Qwen-Lifecycle-* ヘッダーとして付与する。
export interface HostedWorkspaceBrokerOptions {
  baseUrl: string;
  token: string;
  lifecycleAuthority?: () => ManagedSessionLifecycleAuthority | undefined;
  /** Stops for the daemon's owed mount handbacks (#13800). （デーモンが未返却のマウント返却（handback）を止めるための関数群（#13800）） */
  mountHandbacks?: Set<() => void>;
}

// 【補足】値がプレーンなオブジェクトであることを確認して Record として返す。違えば Broker 応答不正として例外。
// Broker の JSON 応答を辿る際に頻繁に使うヘルパー。
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Hosted Workspace Broker response.');
  return value as Record<string, unknown>;
}

// 【補足】Broker が HTTP エラー（非 2xx）を返したことを表す例外。status は HTTP ステータス、
// code は Broker のエラーコード（例: 'runtime_execution_not_found'）、details は追加情報、
// reason は人間向けのエラーメッセージ。呼び出し側は status と code の組で分岐する。
// 【補足】コンストラクタ引数の `readonly status: number` のような書き方は「パラメータプロパティ」で、
// 引数の宣言とフィールドの宣言・代入を同時に行う（Java のフィールド宣言 + this.status = status に相当）。
export class HostedWorkspaceBrokerRejection extends Error {
  constructor(
    readonly status: number,
    readonly code: unknown,
    readonly details?: Record<string, unknown>,
    readonly reason?: string,
  ) {
    super(`Runtime Broker returned HTTP ${status} (${String(code)}).`);
  }
}

// 【補足】実行状態のポーリング中に通信そのもの（接続失敗・タイムアウト）が失敗したことを表す例外。
// Broker の応答（拒否）とは区別され、execute() は waitForUnknown 時にこれを「再試行してよい失敗」として扱う。
export class HostedWorkspaceBrokerTransportError extends Error {
  constructor(cause: TypeError | DOMException) {
    super(`Runtime Broker execution poll failed: ${cause.message}`, { cause });
  }
}

// 【補足】fetch の通信失敗か判定する型ガード。Node.js の fetch はネットワーク失敗で TypeError を、
// AbortSignal.timeout() による時間切れで name が 'TimeoutError' の DOMException を投げる。
function isBrokerTransportFailure(
  cause: unknown,
): cause is TypeError | DOMException {
  return (
    cause instanceof TypeError ||
    (cause instanceof DOMException && cause.name === 'TimeoutError')
  );
}

// 【補足】ファイル履歴操作（fileHistory()）がプロバイダー側で失敗した／操作が不正だったことを示す
// 拒否かどうか。呼び出し側はこれを「ファイル履歴機能が拒否した」として扱い、その他の失敗と区別する。
export function isHostedFileHistoryRefusal(
  cause: unknown,
): cause is HostedWorkspaceBrokerRejection {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    ((cause.status === 409 &&
      cause.code === 'managed_runtime_provider_operation_failed') ||
      (cause.status === 400 &&
        cause.code === 'runtime_control_operation_invalid'))
  );
}

/** The execution states the Broker can report: the four live states it
 * answers for a record it tracks, `unknown` for a still-reconcilable
 * outcome gap, and `abandoned` for a record it fenced terminally (see
 * isTerminalUnknownRejection). The hosted recovery wire vocabulary is the
 * closed subset without `unknown` (see HostedRuntimeRecoveryExecutionState):
 * a new state here must be folded deliberately, or the client-side
 * validator rejects the whole report.
 *
 * 日本語
 * Broker が報告しうる実行状態。追跡中のレコードについて答える 4 つの生存状態（prepared・executing・
 * cancel_requested・settled）、まだ照合（reconcile）可能な結果の空白を表す `unknown`、そして終端として
 * 囲い込んだ（fence した）レコードを表す `abandoned`（isTerminalUnknownRejection を参照）。Hosted の
 * リカバリー用ワイヤ語彙は `unknown` を除いた閉じた部分集合である（HostedRuntimeRecoveryExecutionState
 * を参照）。ここに新しい状態を加えるなら意図的にそちらへ反映させること。さもないとクライアント側の
 * 検証器がレポート全体を拒否する。 */
export type HostedBrokerExecutionState =
  | 'prepared'
  | 'executing'
  | 'cancel_requested'
  | 'settled'
  | 'abandoned'
  | 'unknown';

/** The Broker fences a record ABANDONED on loss evidence alone and marks the
 * terminal answer with details.terminal; the record proves no stop, it only
 * proves the outcome can never be observed again.
 *
 * 日本語
 * Broker は消失の証拠だけでレコードを ABANDONED として囲い込み、終端の回答であることを details.terminal で
 * 示す。そのレコードは（実行の）停止を証明するものではなく、結果が二度と観測できないことだけを証明する。
 * 【補足】409 'runtime_broker_execution_unknown' のうち details.terminal === true のものが該当。
 * terminal でない unknown は、まだ照合すれば結果が分かる可能性がある。 */
export function isTerminalUnknownRejection(
  cause: unknown,
): cause is HostedWorkspaceBrokerRejection {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    cause.status === 409 &&
    cause.code === 'runtime_broker_execution_unknown' &&
    cause.details?.['terminal'] === true
  );
}

/**
 * The release-mount handback sweeps nothing (unlike the drain release), so it
 * refuses while any work is still live or unproven — background processes
 * included. Those refusals are the handback's "keep it attached, retry once it
 * settles" fence (R14-2): an owner closing non-terminally names them as
 * recovery-required instead of letting a raw rejection escape as a generic
 * close failure. The codes are the documented release-mount refusals
 * (docs/design/workspace-execution-mount-recovery-block-release.md). The 503
 * reconciliation answer joins them (R15-2): a Broker that restarted beside the
 * Harness holds no resident Session Context, so it proves nothing was handed
 * back — name it recovery-required (attached/retryable), exactly as the close's
 * held-Runtime drain already tolerates it, never read it as a successful handback.
 * The 409 admission_closed joins them (R15-2): a close, archive or delete racing
 * the handback owns the mount release through its own drain, so the detach backs
 * off attached/retryable instead of escaping as a generic close failure.
 *
 * 日本語
 * マウント解放（release-mount）による返却は、drain 付きの解放と違って何も掃除しない。そのため、
 * バックグラウンドプロセスを含め、まだ生きている・または終了が証明されていない処理があれば拒否される。
 * これらの拒否は、返却における「接続したままにし、落ち着いたら再試行する」という囲い（R14-2）である。
 * 非終端の close を行うオーナーは、生の拒否を汎用的な close 失敗として漏らす代わりに、これらを
 * 「リカバリーが必要（recovery-required）」と名指しする。コードは文書化された release-mount の拒否である
 * （docs/design/workspace-execution-mount-recovery-block-release.md）。503 の照合要求（reconciliation）も
 * これに加わる（R15-2）。Harness と並んで再起動した Broker は常駐セッションコンテキストを持たないため、
 * 何かが返却されたことを何も証明しない。close の保持中 Runtime の drain が既にそれを許容しているのと
 * まったく同様に、recovery-required（接続維持・再試行可能）として扱い、返却成功とは決して読まない。
 * 409 admission_closed も加わる（R15-2）。返却と競合する close・archive・delete は、自身の drain を通じて
 * マウント解放を担うので、切り離し（detach）は汎用的な close 失敗として漏れるのではなく、接続維持・
 * 再試行可能として引き下がる。
 * 【補足】true のとき、その拒否は「今は返却できないが、後で再試行すればよい」ことを意味する。
 */
export function fencedMountHandback(
  cause: unknown,
): cause is HostedWorkspaceBrokerRejection {
  return (
    cause instanceof HostedWorkspaceBrokerRejection &&
    ((cause.status === 409 &&
      (cause.code === 'runtime_session_busy' ||
        cause.code === 'runtime_session_conflict' ||
        cause.code === 'workspace_writer_unproven' ||
        cause.code === 'runtime_admission_closed')) ||
      (cause.status === 503 &&
        cause.code === 'runtime_reconciliation_required'))
  );
}

/** A recovery read asked the original Runtime once and still could not prove
 * whether the command committed. The caller reports the execution as unknown
 * and re-checks later; it must never dispatch the command again.
 *
 * 日本語
 * リカバリー読み取りで元の Runtime に一度問い合わせたが、それでもコマンドがコミットされたかを証明
 * できなかった。呼び出し元はその実行を unknown として報告し、後で再確認する。コマンドを再度
 * ディスパッチしてはならない（二重実行になる可能性があるため）。
 * 【補足】execute() を reconcileUnknownOnce: true で呼んだときに投げられる。 */
export class HostedWorkspaceBrokerExecutionUnresolved extends Error {
  constructor() {
    super('Runtime execution outcome remains unknown after reconciliation.');
  }
}

// 【補足】1 つの Hosted セッション × 1 つの Runtime セッションに対する Broker クライアント。
// 状態として、リース獲得済みか（leaseAcquired）、解決済みの能力ダイジェスト（capability）、
// Runtime のバインディング（runtime: bindingId・generation・workspaceGeneration）、最新の
// マウントクレーム（claim）、計測付きツール結果（measuredResults）などを保持する。
// 生成元: hosted-harness-session/session-open.ts、turn.ts、lifecycle-routes.ts など（new HostedWorkspaceBroker）。
export class HostedWorkspaceBroker {
  // 【補足】拡張/スキルの制御で期待する Runtime バインディング。Runtime が入れ替わっていないことを
  // Broker 側に検証させるため、runtimeMetadataControl() が expected* として送る。
  private extensionBinding?: { runtimeBindingId: string; generation: string };
  private readonly baseUrl: URL;
  private leaseAcquired = false;
  private capability?: string;
  // 【補足】実行 ID → 計測情報（実行時間等の measurements と結果ダイジェスト）。計測対応の能力で
  // 実行した結果を readToolResult() が記録し、呼び出し側が toolMeasurements() で取り出して
  // releaseToolMeasurements() で破棄する。
  private readonly measuredResults = new Map<
    string,
    { measurements: ManagedToolMeasurements | null; resultDigest: string }
  >();

  releaseToolMeasurements(id: string): void {
    this.measuredResults.delete(id);
  }

  toolMeasurements(id: string) {
    return this.measuredResults.get(id);
  }

  // 【補足】ツール実行結果から diagnostics（計測メタデータ）を取り除いて返す。diagnostics があれば
  // 形（protocolVersion 4、executionProtocol 2 か 3、キーがちょうど 4 つ、resultDigest が SHA-256 16 進）を
  // 厳密に検証し、measuredResults に記録する。`const { diagnostics, ...base } = result` は分割代入で、
  // diagnostics 以外のプロパティを base にまとめる（rest 構文）。
  private readToolResult(id: string, value: unknown): Record<string, unknown> {
    const result = object(value);
    const { diagnostics, ...base } = result;
    if (diagnostics !== undefined) {
      const metadata = object(diagnostics);
      if (
        metadata['protocolVersion'] !== 4 ||
        ![2, 3].includes(metadata['executionProtocol'] as number) ||
        Object.keys(metadata).sort().join(',') !==
          'executionProtocol,measurements,protocolVersion,resultDigest' ||
        typeof metadata['resultDigest'] !== 'string' ||
        !/^[0-9a-f]{64}$/.test(metadata['resultDigest'])
      )
        throw new Error('Invalid measured tool result.');
      this.measuredResults.set(id, {
        measurements:
          metadata['measurements'] === null
            ? null
            : parseManagedToolMeasurements(metadata['measurements']),
        resultDigest: metadata['resultDigest'],
      });
    }
    return base;
  }
  // 【補足】能力解決の進行中 Promise。同時に複数回 resolveCapabilities() が呼ばれても HTTP 要求を
  // 1 回にまとめるためのキャッシュ（失敗時はクリアして再試行可能にする）。
  private capabilityResolution?: Promise<void>;
  // 【補足】Runtime を用意したプロビジョナーの種類（Broker が返した場合のみ）。
  provisionerKind?: string;
  // 【補足】acquire() 応答の mcpParkable。サスペンド時に MCP 接続を破棄（drain）せず保持（park）できる
  // Runtime かどうか。hosted-mcp-session.ts の parkable()/park() が参照する。
  mcpParkable = false;
  // 【補足】harnessSessionId（Hosted セッション ID）と runtimeSessionId（Broker 上の Runtime セッション ID）。
  // request() はこの 2 つを毎回リクエストに含め、応答のエコーと一致することを検証する。
  private readonly identity: {
    harnessSessionId: string;
    runtimeSessionId: string;
  };
  runtime?: {
    bindingId: string;
    generation: string;
    workspaceGeneration: string;
  };

  get runtimeSessionId(): string {
    return this.identity.runtimeSessionId;
  }

  get harnessSessionId(): string {
    return this.identity.harnessSessionId;
  }

  get acquired(): boolean {
    return this.leaseAcquired;
  }

  // 【補足】`get` はゲッター（プロパティのように broker.capabilityDigest で読める）。能力は
  // resolveCapabilities()/acquire() 等で解決されるまで不明なので、解決前に読むと例外になる。
  get capabilityDigest(): string {
    if (this.capability === undefined)
      throw new Error('Runtime capability is unavailable before resolution.');
    return this.capability;
  }

  constructor(
    private readonly options: HostedWorkspaceBrokerOptions,
    private readonly key: ManagedSessionKey,
    runtimeSessionId: string,
  ) {
    this.baseUrl = resolveManagedRuntimeBrokerBaseUrl(options.baseUrl);
    this.identity = { harnessSessionId: key.sessionId, runtimeSessionId };
  }

  // 【補足】ファイル履歴（チェックポイント）の操作を Runtime の control ルートに送る。
  // 下の最初の 3 つはオーバーロードシグネチャ（宣言のみ。Java のメソッドオーバーロードに近いが、
  // 実装本体は 4 つ目の 1 つだけ）。
  // Exclude/Extract はユニオン型から条件に合う要素を除く/取り出すユーティリティ型で、
  // action が 'rewind' の操作だけ戻り値に変更ファイル一覧や競合フラグを含む形になる。
  async fileHistory(
    operation: Exclude<RawFileHistoryOperation, { action: 'rewind' }>,
  ): Promise<HostedFileHistoryState>;
  async fileHistory(
    operation: Extract<RawFileHistoryOperation, { action: 'rewind' }>,
  ): Promise<{
    state: HostedFileHistoryState;
    filesChanged: string[];
    filesFailed: string[];
    conflict: boolean;
  }>;
  async fileHistory(operation: RawFileHistoryOperation): Promise<
    | HostedFileHistoryState
    | {
        state: HostedFileHistoryState;
        filesChanged: string[];
        filesFailed: string[];
        conflict: boolean;
      }
  >;
  async fileHistory(operation: RawFileHistoryOperation): Promise<unknown> {
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
    );
    return parseManagedRuntimeProviderResult(operation, response['result'], {
      ...this.identity,
      turnKind: 'bootstrap',
    });
  }

  /** The Session's project instruction files, read outside the execution ledger. （セッションのプロジェクト指示ファイル（QWEN.md 等）を、実行台帳の外で読む） */
  // 【補足】`as const` はリテラル型として固定する指定で、kind が string ではなく 'workspace-context' 型になる。
  async workspaceContext(): Promise<ManagedWorkspaceContextFile[]> {
    const operation = { kind: 'workspace-context' } as const;
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
    );
    return parseManagedRuntimeProviderResult(operation, response['result'], {
      ...this.identity,
      turnKind: 'bootstrap',
    }) as ManagedWorkspaceContextFile[];
  }

  // 【補足】Runtime を事前に起動（ウォームアップ）するよう Broker に依頼する。応答に runtime があれば
  // バインディング情報を取り込む。
  async warm(): Promise<void> {
    const response = await this.harnessRequest('/runtimes:warm', {});
    if (response['runtime'] !== undefined) this.readRuntime(response);
  }

  // 【補足】Runtime の能力ダイジェストを一度だけ解決する。`??=` は「左辺が null/undefined のときだけ
  // 代入する」演算子で、進行中の Promise があればそれを共有する。失敗したら Promise をクリアして例外を再送出する。
  async resolveCapabilities(): Promise<void> {
    if (this.capability !== undefined) return;
    await (this.capabilityResolution ??= this.harnessRequest(
      '/runtimes:capabilities',
      {},
    )
      .then((response) => this.readRuntime(response))
      .catch((cause: unknown) => {
        this.capabilityResolution = undefined;
        throw cause;
      }));
  }

  // 【補足】保存済みの Workspace コンテキスト（作業ディレクトリの相対パスと、その版）を読む。
  // 未保存なら null。パスは安全性のため厳しく検証する: 制御文字なし・絶対パスでない・バックスラッシュや
  // URL スキームを含まない・空要素や '..' を含まない（パストラバーサル対策）。版は 1〜19 桁の正整数文字列。
  async readWorkspaceContext(): Promise<{
    cwdRelative: string;
    contextRevision: string;
  } | null> {
    const response = await this.harnessRequest('/runtimes:capabilities', {});
    this.readRuntime(response);
    // 【補足】`== null` は null と undefined の両方に一致する（=== ではない点に注意）。
    if (response['workspaceContext'] == null) return null;
    const context = object(response['workspaceContext']);
    const cwd = context['cwdRelative'];
    const revision = context['contextRevision'];
    if (
      typeof cwd === 'string' &&
      [...cwd].some((character) => character.codePointAt(0)! < 32)
    )
      throw new Error('Invalid saved Workspace context.');
    if (
      typeof cwd !== 'string' ||
      !cwd ||
      cwd.startsWith('/') ||
      cwd.includes('\\') ||
      cwd.includes('://') ||
      cwd.split('/').some((part) => !part || part === '..') ||
      typeof revision !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(revision)
    )
      throw new Error('Invalid saved Workspace context.');
    return { cwdRelative: cwd, contextRevision: revision };
  }

  // 【補足】このセッションに公開されている MCP サーバー定義を取得・検証する。最大 128 件、transport は
  // stdio/streamable-http/sse のいずれか、(serverId, serverRevision) の重複は不可。originalOwner が true なら
  // 元のオーナーである Runtime セッション ID を添えて問い合わせる。`\0`（NUL 文字）は ID と版を連結する
  // 区切りで、どちらの値にも現れない文字を使って衝突を防いでいる。
  async mcpDefinitions(
    originalOwner = false,
  ): Promise<readonly HostedPublishedMcpServer[]> {
    const response = await this.harnessRequest(
      `/harness-sessions/${encodeURIComponent(this.key.sessionId)}/mcp-definitions`,
      originalOwner ? { runtimeSessionId: this.runtimeSessionId } : {},
    );
    const servers = response['servers'];
    if (!Array.isArray(servers) || servers.length > 128)
      throw new Error('Invalid published MCP definitions.');
    const identities = new Set<string>();
    return servers.map((value: unknown) => {
      const server = object(value);
      const { transport, ...pin } = server;
      const [parsed] = parseHostedMcpServers([pin]);
      const identity = `${parsed.serverId}\0${parsed.serverRevision}`;
      if (
        !['stdio', 'streamable-http', 'sse'].includes(String(transport)) ||
        identities.has(identity)
      )
        throw new Error('Invalid published MCP definition.');
      identities.add(identity);
      return {
        ...parsed,
        transport: transport as HostedPublishedMcpServer['transport'],
      };
    });
  }

  // 【補足】ライフサイクル操作（close 等）の権限が設定されているときだけ、Broker にその操作を
  // 承認させる（ヘッダーは request() が付ける）。
  async authorizeLifecycle(): Promise<void> {
    if (this.options.lifecycleAuthority?.())
      await this.request('/runtimes:authorize-lifecycle', {});
  }

  // The latest acquire's mount claim, recorded before the request leaves
  // so that a reply lost after the grant still names it: only that claim
  // may hand the mount back, and any later acquire supersedes it (#13800).
  // 最新の acquire のマウントクレーム。要求を送り出す前に記録しておくので、許可後に応答が失われても
  // クレームを名指しできる。そのクレームだけがマウントを返却でき、後続の acquire があればそれが上書きする（#13800）。
  private claim?: string;

  mountClaim(): string | undefined {
    return this.claim;
  }

  // 【補足】Runtime セッションのリース（実行環境の占有権）を獲得する。新しいマウントクレーム ID を
  // UUID で作って送り、expected（リカバリー時に期待するバインディング ID と世代）があれば併せて送る。
  // 成功すると Runtime バインディングを取り込み、leaseAcquired を true にする。
  async acquire(expected?: {
    runtimeBindingId: string;
    generation: string;
  }): Promise<void> {
    this.claim = randomUUID();
    const response = await this.request('/tool-sessions:acquire', {
      turnKind: 'bootstrap',
      mountClaimId: this.claim,
      ...(expected
        ? {
            recoveryBindingId: expected.runtimeBindingId,
            recoveryGeneration: expected.generation,
          }
        : {}),
    });
    if (response['acquired'] !== true)
      throw new Error('Runtime did not acquire the Session.');
    this.readRuntime(response);
    this.mcpParkable = response['mcpParkable'] === true;
    this.leaseAcquired = true;
  }

  // 【補足】Broker 応答の scope と runtime を検証して取り込む。
  // 1. scope のテナント ID・ワークスペース ID が保存済みセッションのキーと一致すること
  // 2. 能力ダイジェストが既知のもの（resident は isolationClass が 'workspace' の場合のみ）であること
  // 3. 既に能力を解決済みなら、同じダイジェストであること（途中で Runtime の種類が変わるのを防ぐ）
  // 4. runtime があれば bindingId と世代（1〜19 桁の正整数文字列）を検証して this.runtime に保存
  // 1〜3 に違反すると「セッションと一致しない」として例外を投げる（別テナントへの誤接続防止）。
  // 4 やプロビジョナー種類（provisionerKind）が不正な場合は、それぞれ別のメッセージで例外を投げる。
  private readRuntime(response: Record<string, unknown>): void {
    const scope = object(response['scope']);
    if (
      scope['tenantId'] !== this.key.tenantId ||
      scope['workspaceId'] !== this.key.workspaceId ||
      (scope['capabilityDigest'] !== WORKSPACE_CAPABILITY_DIGEST &&
        scope['capabilityDigest'] !== MEASURED_WORKSPACE_CAPABILITY_DIGEST &&
        scope['capabilityDigest'] !==
          MEASURED_WORKSPACE_TERMINAL_CAPABILITY_DIGEST &&
        scope['capabilityDigest'] !==
          MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST &&
        scope['capabilityDigest'] !==
          MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST &&
        !(
          scope['capabilityDigest'] === RESIDENT_WORKSPACE_CAPABILITY_DIGEST &&
          scope['isolationClass'] === 'workspace'
        )) ||
      (this.capability !== undefined &&
        this.capability !== scope['capabilityDigest'])
    )
      throw new Error(
        'Hosted Workspace Broker scope does not match the saved Session.',
      );
    this.capability = scope['capabilityDigest'] as string;
    const runtime = response['runtime'];
    if (runtime !== undefined) {
      const binding = object(runtime);
      const generation = String(binding['generation']);
      const workspaceGeneration = String(scope['workspaceGeneration']);
      if (
        typeof binding['bindingId'] !== 'string' ||
        !/^[1-9][0-9]{0,18}$/u.test(generation) ||
        !/^[1-9][0-9]{0,18}$/u.test(workspaceGeneration)
      )
        throw new Error('Runtime Broker binding is invalid.');
      this.runtime = {
        bindingId: binding['bindingId'],
        generation,
        workspaceGeneration,
      };
      if (
        binding['provisionerKind'] !== undefined &&
        (typeof binding['provisionerKind'] !== 'string' ||
          binding['provisionerKind'].length === 0)
      )
        throw new Error('Runtime Broker provider is invalid.');
      this.provisionerKind = binding['provisionerKind'] as string | undefined;
    }
  }

  /** Phase 3b: set by the latest registerPublisher when the worker signals
   * it owns the background capture and Monitor policy.
   * （フェーズ 3b: ワーカーがバックグラウンド出力のキャプチャとモニター方針を自分で担うと通知したとき、
   * 最新の registerPublisher が設定する） */
  observationOwned = false;
  // 【補足】ワーカーが観測済みとして報告した実行 ID → シーケンス番号。registerPublisher() が更新する。
  observedRuns: Readonly<Record<string, number>> = {};

  // 【補足】Shell 出力のパブリッシャー（出力を受け取る URL とトークン）を Runtime に登録し、
  // バインディング世代（1〜2^63-1 の整数文字列）を返す。BigInt は任意精度整数で、`2n ** 63n - 1n` は
  // Java の Long.MAX_VALUE に相当する上限チェック（Number では 2^53 を超えると精度が落ちるため）。
  // 応答の observedRuns は、安全な非負整数の値だけを採用する。
  async registerPublisher(
    publisher: {
      url: string;
      token: string;
    },
    writerGeneration?: number,
  ): Promise<string> {
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}:publisher`,
      {
        publisher,
        ...(writerGeneration !== undefined ? { writerGeneration } : {}),
      },
    );
    const generation = response['bindingGeneration'];
    if (
      response['installed'] !== true ||
      typeof generation !== 'string' ||
      !/^[1-9][0-9]{0,18}$/.test(generation) ||
      BigInt(generation) > 2n ** 63n - 1n
    ) {
      throw new Error('Runtime did not install the original Shell publisher.');
    }
    this.observationOwned = response['observation'] === true;
    const rawRuns = response['observedRuns'];
    if (rawRuns && typeof rawRuns === 'object' && !Array.isArray(rawRuns)) {
      const parsed: Record<string, number> = {};
      for (const [id, seq] of Object.entries(
        rawRuns as Record<string, unknown>,
      )) {
        const value = Number(seq);
        if (Number.isSafeInteger(value) && value >= 0) {
          parsed[id] = value;
        }
      }
      this.observedRuns = parsed;
    } else {
      this.observedRuns = {};
    }
    return generation;
  }

  // 【補足】登録したパブリッシャーを切り離す。appliedThrough は、実行ごとにどのシーケンス番号まで
  // 反映済みかを Runtime に伝えるためのもの。
  async detachPublisher(
    writerGeneration: number,
    appliedThrough?: Readonly<Record<string, number>>,
  ): Promise<void> {
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/publisher/detach`,
      {
        writerGeneration,
        ...(appliedThrough ? { appliedThrough } : {}),
      },
    );
    if (response['detached'] !== true) {
      throw new Error('Runtime did not detach the Shell publisher.');
    }
  }

  // 【補足】ステージング済みの配信（バックグラウンド処理の出力などを Harness へ渡すために Broker 側に
  // 一時保管されたエントリ）を一覧する。応答は最大 16 MiB まで許可する（通常は 2 MiB）。
  // acknowledgeStagedDeliveries() で throughSeq までを受領済みとして通知する。
  async listStagedDeliveries(writer: {
    readonly writerId: string;
    readonly writerGeneration: number;
  }): Promise<ManagedDeliveryEntry[]> {
    const response = await this.request(
      `/harness-sessions/${encodeURIComponent(this.key.sessionId)}/staged-deliveries/list`,
      {
        writerId: writer.writerId,
        writerGeneration: writer.writerGeneration,
      },
      true,
      16 * 1024 * 1024,
    );
    const entries = response['entries'];
    if (!Array.isArray(entries)) {
      throw new Error('Runtime Broker staged deliveries response is invalid.');
    }
    return entries.map(parseManagedDeliveryEntry);
  }

  async acknowledgeStagedDeliveries(
    writer: {
      readonly writerId: string;
      readonly writerGeneration: number;
    },
    executionCallId: string,
    throughSeq: number,
  ): Promise<void> {
    const response = await this.harnessRequest(
      `/harness-sessions/${encodeURIComponent(this.key.sessionId)}/staged-deliveries/acknowledge`,
      {
        writerId: writer.writerId,
        writerGeneration: writer.writerGeneration,
        executionCallId,
        throughSeq,
      },
    );
    if (response['acknowledged'] !== true) {
      throw new Error('Runtime Broker did not acknowledge staged deliveries.');
    }
  }

  // 【補足】ツール実行の予約（prepare）。冪等キー `${runtimeSessionId}:${callId}` と引数ダイジェストを送り、
  // Broker が発行した executionCallId を返す。同じキーで再送しても同じ予約になるので、通信失敗
  // （TypeError / TimeoutError）のときに限り 1 回だけ再送する。応答の状態が 'prepared'（新規の予約）で
  // なければ例外。計測対応の能力なら resultProtocol: 4、inputDigest があれば runtimeProtocol: 3 を付ける。
  // 主な呼び出し元: hosted-workspace-tool-turn.ts のツール実行処理。
  async prepare(
    callId: string,
    digest: string,
    inputDigest?: string,
    turnId = this.identity.runtimeSessionId,
  ): Promise<string> {
    const reservation = {
      idempotencyKey: `${this.identity.runtimeSessionId}:${callId}`,
      turnId,
      toolCallId: callId,
      requestDigest: digest,
      reference: {
        sessionId: this.identity.runtimeSessionId,
        promptId: turnId,
        callId,
        argsDigest: digest,
        ...(isMeasuredWorkspaceCapability(this.capability ?? '')
          ? { resultProtocol: 4 }
          : {}),
        ...(inputDigest ? { runtimeProtocol: 3, inputDigest } : {}),
      },
    };
    let response: Record<string, unknown>;
    try {
      response = await this.request('/executions:prepare', reservation);
    } catch (cause) {
      if (
        !(cause instanceof TypeError) &&
        !(cause instanceof DOMException && cause.name === 'TimeoutError')
      )
        throw cause;
      response = await this.request('/executions:prepare', reservation);
    }
    const id = response['executionCallId'];
    if (
      typeof id !== 'string' ||
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(id) ||
      object(response['status'])['state'] !== 'prepared'
    )
      throw new Error(
        'Hosted Workspace Broker did not reserve a fresh execution.',
      );
    return id;
  }

  /**
   * A reservation that may already be settled: the managed automation gate
   * derives its call id from the occurrence, so a retried fire prepares the
   * same key again. The Broker answers a terminal record under that key
   * with the identical reference as that record, and this reads its settled
   * result back instead of refusing the non-fresh state as `prepare` does.
   *
   * 日本語
   * 既に確定（settled）している可能性がある予約。マネージド自動化ゲートは発生（occurrence）から呼び出し ID を
   * 導出するので、再試行された発火は同じキーを再度 prepare する。Broker はそのキーの終端レコードについて
   * そのレコードと同一の参照で答えるので、`prepare` のように新規でない状態を拒否するのではなく、確定済みの
   * 結果を読み戻す。
   * 【補足】呼び出し元: hosted-automation-gate.ts。戻り値の settled があれば実行済み、無ければ新規予約。
   */
  async prepareReplayable(
    callId: string,
    digest: string,
  ): Promise<{
    executionCallId: string;
    settled?: ManagedToolResultPayload;
  }> {
    const reservation = {
      idempotencyKey: `${this.identity.runtimeSessionId}:${callId}`,
      turnId: this.identity.runtimeSessionId,
      toolCallId: callId,
      requestDigest: digest,
      reference: {
        sessionId: this.identity.runtimeSessionId,
        promptId: this.identity.runtimeSessionId,
        callId,
        argsDigest: digest,
      },
    };
    let response: Record<string, unknown>;
    try {
      response = await this.request('/executions:prepare', reservation);
    } catch (cause) {
      if (
        !(cause instanceof TypeError) &&
        !(cause instanceof DOMException && cause.name === 'TimeoutError')
      )
        throw cause;
      response = await this.request('/executions:prepare', reservation);
    }
    const id = response['executionCallId'];
    if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(id))
      throw new Error('Hosted Workspace Broker did not name the execution.');
    const status = object(response['status']);
    if (status['state'] === 'prepared') return { executionCallId: id };
    if (status['state'] === 'settled') {
      return {
        executionCallId: id,
        settled: settledResult({
          ...status,
          result: this.readToolResult(id, status['result']),
        }),
      };
    }
    throw new Error(
      'Hosted Workspace Broker answered a reservation that is neither fresh nor settled.',
    );
  }

  // 【補足】Tool v3 プロトコルでの予約。publicationId（出力の公開先）を伴い、実行 ID に加えて
  // Runtime バインディング ID と世代を返す。v2 の prepare() と違い通信失敗時の再送はしない。
  async prepareV3(
    callId: string,
    argsDigest: string,
    requestDigest: string,
    publicationId: string,
    turnId: string,
  ): Promise<{
    executionCallId: string;
    runtimeBindingId: string;
    bindingGeneration: string;
  }> {
    const response = await this.request('/executions:prepare', {
      idempotencyKey: `${this.identity.runtimeSessionId}:${callId}`,
      // One pair, two axes, same as the publisher registration: the
      // logical turn id on the checkpoint axis (the reserve's reference
      // and the persisted execution must both carry it, or the
      // publication store's `execution.turnId == reference.promptId`
      // refuses), the mapped Runtime Session on the execution axis.
      // パブリッシャー登録と同じく、1 組で 2 つの軸を持つ。チェックポイント軸には論理ターン ID
      // （予約の reference と永続化される execution の両方が持つ必要があり、そうでないと公開ストアの
      // `execution.turnId == reference.promptId` が拒否する）、実行軸には対応付けられた Runtime セッション。
      turnId,
      toolCallId: callId,
      requestDigest,
      toolProtocol: 'v3',
      publicationId,
      reference: {
        sessionId: this.identity.runtimeSessionId,
        promptId: turnId,
        callId,
        argsDigest,
        ...(isMeasuredWorkspaceCapability(this.capability ?? '')
          ? { resultProtocol: 4 }
          : {}),
      },
    });
    const executionCallId = response['executionCallId'];
    const runtimeBindingId = response['runtimeBindingId'];
    const bindingGeneration = response['bindingGeneration'];
    if (
      typeof executionCallId !== 'string' ||
      typeof runtimeBindingId !== 'string' ||
      typeof bindingGeneration !== 'string' ||
      !/^[1-9][0-9]{0,18}$/u.test(bindingGeneration) ||
      object(response['status'])['state'] !== 'prepared'
    )
      throw new Error(
        'Hosted Broker did not reserve the original Tool v3 execution.',
      );
    return { executionCallId, runtimeBindingId, bindingGeneration };
  }

  // 【補足】Tool v3 の実行を開始し、確定するまでポーリングする。手順:
  // 1. 未中断なら `:start` を送る。確定的な失敗（400/401/403/404/409、または v3 非対応の 501）なら即例外、
  //    それ以外の失敗は「開始されたか不明（startUncertain）」として扱う
  // 2. 最大 30 分、100ms 間隔で状態をポーリングする。中断シグナルが立ったら一度だけ `:cancel` を送る
  // 3. 'settled' なら結果を検証して返す
  // 4. 開始が不明なまま 'prepared' を 10 回観測したら `:start` を再送する（初回を含め開始試行は合計 3 回まで）
  // 5. 生存状態以外（unknown 等）なら例外
  async executeV3(
    id: string,
    payloadJson: string,
    publicationId: string,
    publicationToken: string,
    signal: AbortSignal,
  ): Promise<ToolResultEnvelope> {
    const path = `/executions/${encodeURIComponent(id)}`;
    let response: Record<string, unknown> | undefined;
    let cancellationSent = false;
    let startUncertain = false;
    let startAttempts = 0;
    let preparedObservations = 0;
    const definiteStartFailure = (failure: unknown): boolean =>
      failure instanceof HostedWorkspaceBrokerRejection &&
      ([400, 401, 403, 404, 409].includes(failure.status) ||
        (failure.status === 501 &&
          failure.code === 'runtime_tool_v3_unsupported'));
    if (!signal.aborted) {
      startAttempts++;
      try {
        response = await this.request(`${path}:start`, {
          payloadJson,
          publicationId,
          publicationToken,
        });
      } catch (failure) {
        if (definiteStartFailure(failure)) throw failure;
        startUncertain = true;
      }
    }
    const deadline = Date.now() + 30 * 60_000;
    while (Date.now() < deadline) {
      if (signal.aborted && !cancellationSent) {
        cancellationSent = true;
        response = await this.request(`${path}:cancel`, {});
      }
      response ??= await this.pollExecution(path);
      if (response['executionCallId'] !== id)
        throw new Error('Tool v3 execution identity changed.');
      const status = object(response['status']);
      if (status['state'] === 'settled') {
        const result = this.readToolResult(id, status['result']);
        if (
          !['success', 'error', 'cancelled', 'not_started'].includes(
            String(result['executionStatus']),
          ) ||
          !Array.isArray(result['responseParts'])
        )
          throw new Error('Tool v3 result is invalid.');
        return result as unknown as ToolResultEnvelope;
      }
      if (status['state'] === 'prepared' && startUncertain && !signal.aborted) {
        preparedObservations++;
        if (preparedObservations >= 10) {
          if (startAttempts >= 3)
            throw new Error('Tool v3 start was not confirmed.');
          startAttempts++;
          preparedObservations = 0;
          try {
            response = await this.request(`${path}:start`, {
              payloadJson,
              publicationId,
              publicationToken,
            });
            startUncertain = false;
          } catch (failure) {
            if (definiteStartFailure(failure)) throw failure;
            response = undefined;
          }
          continue;
        }
      }
      if (
        !['prepared', 'executing', 'cancel_requested'].includes(
          String(status['state']),
        )
      )
        throw new Error('Tool v3 execution outcome is unknown.');
      response = undefined;
      await delay(100);
    }
    throw new Error('Tool v3 execution exceeded its observation deadline.');
  }

  // 【補足】予約済みの実行（v2）を開始し、確定まで観測する。
  // - observationMs: 観測期限（既定 2 分）。超えたら例外
  // - waitForUnknown: 結果が unknown や通信失敗でも諦めず 250ms 間隔で待ち続ける（照合付きで読む）
  // - reconcileUnknownOnce: unknown なら元の Runtime に一度だけ照合を依頼し、それでも確定しなければ
  //   HostedWorkspaceBrokerExecutionUnresolved を投げる（二重実行を避けるため再ディスパッチはしない）
  // 中断シグナルが立つと一度だけ `:cancel` を送る（送信が通信失敗なら再送できるようフラグを戻す）。
  // 開始応答が失われても再開始はしない。ポーリングで結果を確認する。
  async execute(
    id: string,
    payloadJson: string,
    signal: AbortSignal,
    observationMs = 120_000,
    waitForUnknown = false,
    reconcileUnknownOnce = false,
  ): Promise<
    ManagedToolResultPayload & { capture?: ToolResultCapture | null }
  > {
    const path = `/executions/${encodeURIComponent(id)}`;
    let response: Record<string, unknown> | undefined;
    let cancellationSent = false;
    let reconciledUnknown = false;
    if (!signal.aborted) {
      try {
        response = await this.request(`${path}:start`, { payloadJson });
      } catch (error) {
        if (
          error instanceof HostedWorkspaceBrokerRejection &&
          ((error.status === 409 &&
            (error.code === 'runtime_idempotency_conflict' ||
              error.code === 'runtime_execution_conflict')) ||
            // A payload the Broker refused to parse never became an
            // invocation, so no poll can turn it into a reply.
            // Broker が解析を拒否したペイロードは呼び出しにならなかったので、ポーリングしても応答は得られない。
            (error.status === 400 && error.code === 'runtime_payload_invalid'))
        )
          throw error;
        // A lost start reply is not permission to start another invocation.
        // 開始の応答が失われたことは、別の呼び出しを開始してよい理由にはならない（下のポーリングで確認する）。
      }
    }
    const end = Date.now() + observationMs;
    while (Date.now() < end) {
      const cancelling = signal.aborted && !cancellationSent;
      try {
        if (cancelling) {
          cancellationSent = true;
          response = await this.request(`${path}:cancel`, {});
        }
        response ??= await this.pollExecution(
          waitForUnknown ? `${path}?reconcile=true` : path,
        );
      } catch (cause) {
        const transportFailed =
          cause instanceof HostedWorkspaceBrokerTransportError ||
          isBrokerTransportFailure(cause);
        if (cancelling && transportFailed) cancellationSent = false;
        const stillUnknown =
          cause instanceof HostedWorkspaceBrokerRejection &&
          cause.status === 409 &&
          cause.code === 'runtime_broker_execution_unknown' &&
          !isTerminalUnknownRejection(cause);
        if (reconcileUnknownOnce && stillUnknown && !reconciledUnknown) {
          // The durable record is UNKNOWN: ask the original Runtime once for
          // the evidence that decides the command. A settled answer is the
          // observation; anything else is an outcome the takeover reports as
          // unknown, so it never waits on the gap or dispatches the command
          // again.
          // 永続レコードが UNKNOWN の場合: コマンドの成否を決める証拠を元の Runtime に一度だけ問い合わせる。
          // 確定した回答ならそれを観測結果とし、それ以外は引き継ぎ（takeover）が unknown として報告する
          // 結果になる。空白を待ち続けることも、コマンドを再ディスパッチすることもしない。
          reconciledUnknown = true;
          try {
            response = await this.pollExecution(`${path}?reconcile=true`);
          } catch (asked) {
            if (
              asked instanceof HostedWorkspaceBrokerRejection &&
              asked.status === 409 &&
              asked.code === 'runtime_broker_execution_unknown' &&
              !isTerminalUnknownRejection(asked)
            )
              throw new HostedWorkspaceBrokerExecutionUnresolved();
            throw asked;
          }
          if (object(response['status'])['state'] !== 'settled')
            throw new HostedWorkspaceBrokerExecutionUnresolved();
        } else if (waitForUnknown && (stillUnknown || transportFailed)) {
          response = undefined;
          await delay(250);
          continue;
        } else {
          throw cause;
        }
      }
      if (response['executionCallId'] !== id)
        throw new Error('Runtime execution identity changed.');
      const status = object(response['status']);
      if (status['state'] === 'settled') {
        const result = this.readToolResult(id, status['result']);
        if (
          !['success', 'error', 'cancelled', 'not_started'].includes(
            String(result['executionStatus']),
          ) ||
          (result['executionStatus'] === 'success' &&
            !Array.isArray(result['responseParts'])) ||
          (result['responseParts'] !== undefined &&
            !Array.isArray(result['responseParts']))
        )
          throw new Error('Runtime execution result is invalid.');
        // 【補足】`as unknown as X` は二段階の型アサーション。互換性のない型へ直接アサーションできない
        // ため一度 unknown を経由する。形は上で検証済みという前提。
        return {
          ...result,
          responseParts: result['responseParts'] ?? [],
        } as unknown as ManagedToolResultPayload;
      }
      if (
        !(waitForUnknown && status['state'] === 'unknown') &&
        !['prepared', 'executing', 'cancel_requested'].includes(
          String(status['state']),
        )
      )
        throw new Error('Runtime execution outcome is unknown.');
      response = undefined;
      await delay(waitForUnknown ? 250 : 50);
    }
    throw new Error(
      'Runtime execution did not settle within its observation window.',
    );
  }

  // 【補足】実行のキャンセルを要求する（結果は読まない）。
  async cancel(id: string): Promise<void> {
    await this.request(`/executions/${encodeURIComponent(id)}:cancel`, {});
  }

  /**
   * Requests a cancel and answers the execution's state as the Broker holds
   * it afterwards: a terminal record stays as it settled, so the answer can
   * be the receipt of a run the cancel came too late for.
   *
   * 日本語
   * キャンセルを要求し、その後 Broker が保持している実行状態を答える。終端レコードは確定したときのまま
   * なので、回答は「キャンセルが間に合わなかった実行」の受領証になりうる。
   */
  async cancelReading(
    id: string,
  ): Promise<{ state: string; settled?: ManagedToolResultPayload }> {
    const response = await this.request(
      `/executions/${encodeURIComponent(id)}:cancel`,
      {},
    );
    const status = object(response['status']);
    const state = String(status['state']);
    return state === 'settled'
      ? {
          state,
          settled: settledResult({
            ...status,
            result: this.readToolResult(id, status['result']),
          }),
        }
      : { state };
  }

  // 【補足】MCP 操作（起動・状態確認・キャンセル等）を Runtime の control ルートに送る。応答の operationId が
  // 要求と一致すること（status/cancel では対象操作の ID）、状態が running/settled/outcome_unknown の
  // いずれかであることを検証する。hookControl() はフック版で同じ形。
  async control(
    operation: ManagedMcpControl,
  ): Promise<ManagedMcpOperationView> {
    const envelope = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
    );
    const result = object(envelope['result']);
    if (
      result['operationId'] !==
        (operation.kind === 'mcp-status' || operation.kind === 'mcp-cancel'
          ? operation.targetOperationId
          : operation.operationId) ||
      !['running', 'settled', 'outcome_unknown'].includes(
        String(result['state']),
      )
    )
      throw new Error('Runtime MCP response identity is invalid.');
    return result as unknown as ManagedMcpOperationView;
  }

  async hookControl(
    operation: ManagedHookControl,
  ): Promise<ManagedHookOperationView> {
    const envelope = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
    );
    const result = object(envelope['result']);
    if (
      result['operationId'] !==
        (operation.kind === 'hook-status' || operation.kind === 'hook-cancel'
          ? operation.targetOperationId
          : operation.operationId) ||
      !['running', 'settled', 'outcome_unknown'].includes(
        String(result['state']),
      )
    )
      throw new Error('Runtime Hook response identity is invalid.');
    return result as unknown as ManagedHookOperationView;
  }

  async extensionControl(
    operation: ManagedExtensionRuntimeControl,
  ): Promise<Record<string, unknown>> {
    return this.runtimeMetadataControl(operation);
  }

  async skillControl(
    operation: ManagedRuntimeSkillControl,
  ): Promise<Record<string, unknown>> {
    return this.runtimeMetadataControl(operation);
  }

  // 【補足】拡張・スキルのメタデータ操作を、harness スコープの extensions/control ルートに送る（応答上限 8 MiB）。
  // 期待する Runtime バインディングがあれば送り、応答から最新のバインディングを取り込んで次回の期待値にする。
  // `this.runtime!` の `!` は非 null アサーション（readRuntime() が直前に設定している前提）。
  private async runtimeMetadataControl(
    operation: ManagedExtensionRuntimeControl | ManagedRuntimeSkillControl,
  ): Promise<Record<string, unknown>> {
    const envelope = await this.request(
      `/harness-sessions/${encodeURIComponent(this.key.sessionId)}/extensions/control`,
      {
        operation,
        ...(this.extensionBinding
          ? {
              expectedRuntimeBindingId: this.extensionBinding.runtimeBindingId,
              expectedRuntimeGeneration: this.extensionBinding.generation,
            }
          : {}),
      },
      true,
      8 * 1024 * 1024,
    );
    this.readRuntime(envelope);
    this.extensionBinding = {
      runtimeBindingId: this.runtime!.bindingId,
      generation: this.runtime!.generation,
    };
    const result = object(envelope['result']);
    if (result['operationId'] !== operation.operationId)
      throw new Error('Runtime extension response identity is invalid.');
    return result;
  }

  // 【補足】拡張が提供するコマンドを Runtime 上で実行する。引数の型は `import('...').X` 形式の
  // インライン型 import（ファイル先頭で import せずに型だけ参照する書き方）。
  async extensionCommand(
    operation: import('@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js').ManagedExtensionCommandControl,
  ): Promise<Record<string, unknown>> {
    const envelope = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
    );
    const result = object(envelope['result']);
    if (
      result['operationId'] !== operation.operationId ||
      !['running', 'settled', 'outcome_unknown'].includes(
        String(result['state']),
      )
    )
      throw new Error('Runtime extension command response is invalid.');
    return result;
  }

  // 【補足】拡張制御で期待する Runtime バインディングを外部から設定する（リカバリー等で既知の値を使うため）。
  expectExtensionRuntime(expected: {
    runtimeBindingId: string;
    generation: string;
  }): void {
    this.extensionBinding = expected;
  }

  /**
   * #13896: one watch's maintenance through the client route. A watch
   * answers running, exited or unknown — never the Hook/MCP settlement
   * states — and only `exited` with its evidence proves the watch ended.
   *
   * 日本語
   * #13896: クライアントルートを通じた、1 つの監視（watch）の保守操作。監視は running・exited・unknown の
   * いずれかで答え、フック/MCP の確定状態では答えない。また、証拠（evidence）付きの `exited` だけが
   * 監視の終了を証明する。
   */
  async monitorControl(
    operation: ManagedMonitorControl,
  ): Promise<ManagedMonitorOperationView> {
    const envelope = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}/control`,
      { operation },
    );
    const result = object(envelope['result']);
    if (
      result['operationId'] !== operation.targetOperationId ||
      !['running', 'exited', 'unknown'].includes(String(result['state'])) ||
      (result['state'] === 'exited' && !result['evidence'])
    )
      throw new Error('Runtime Monitor response is invalid.');
    return result as unknown as ManagedMonitorOperationView;
  }

  // 【補足】Tool v3 実行の受領通知。Harness が結果を永続化した後に、配信状態（committed/blocked）と
  // 履歴リビジョンを含む受領証を送る。Broker が確認しなければ例外。
  async acknowledgeV3(
    id: string,
    receipt: {
      executionCallId: string;
      manifest: unknown;
      deliveryStatus: 'committed' | 'blocked';
      historyRevision: number | null;
    },
  ): Promise<void> {
    const response = await this.request(
      `/executions/${encodeURIComponent(id)}:acknowledge`,
      { receipt },
    );
    if (
      response['acknowledged'] !== true ||
      response['executionCallId'] !== id ||
      object(response['status'])['state'] !== 'settled'
    )
      throw new Error('Original Tool v3 ACK was not confirmed.');
  }

  /**
   * Read-only execution state. Only a definitive not-found resolves to
   * undefined; an unknown outcome is not proof that execution stopped, and a
   * terminally abandoned record reaches the caller as the distinct
   * `abandoned` state rather than folding into that sentinel. A settled
   * record also names its result's execution status.
   *
   * `reconcile` is the recovery read: it asks the original Runtime once about
   * an UNKNOWN record instead of answering a state nobody refreshes. A
   * settled answer becomes observable; anything the Runtime still cannot
   * prove keeps the record's UNKNOWN.
   *
   * 日本語
   * 読み取り専用の実行状態。undefined になるのは確定的な not-found のときだけである。unknown の結果は
   * 実行が止まった証明ではなく、終端として放棄されたレコードはその番兵値（undefined）に畳み込まれずに
   * 別個の `abandoned` 状態として呼び出し元に届く。確定済みレコードは結果の実行ステータスも示す。
   *
   * `reconcile` はリカバリー用の読み取りで、誰も更新しない状態を答える代わりに、UNKNOWN レコードについて
   * 元の Runtime に一度問い合わせる。確定した回答なら観測可能になり、Runtime がまだ証明できないものは
   * レコードの UNKNOWN のまま残る。
   * 【補足】`options: { reconcile?: boolean } = {}` は省略時に空オブジェクトになる既定引数。
   */
  async status(
    id: string,
    options: { reconcile?: boolean } = {},
  ): Promise<
    | {
        state: HostedBrokerExecutionState;
        executionStatus?: string;
      }
    | undefined
  > {
    let response: Record<string, unknown>;
    const path = `/executions/${encodeURIComponent(id)}`;
    try {
      response = await this.request(
        options.reconcile === true ? `${path}?reconcile=true` : path,
      );
    } catch (cause) {
      if (cause instanceof HostedWorkspaceBrokerRejection) {
        if (
          cause.status === 404 &&
          cause.code === 'runtime_execution_not_found'
        )
          return undefined;
        if (
          cause.status === 409 &&
          cause.code === 'runtime_broker_execution_unknown'
        )
          // The terminal marker distinguishes a fenced ABANDONED record from
          // a still-reconcilable UNKNOWN; only the latter may yet be running.
          // 終端マーカーが、囲い込まれた ABANDONED レコードと、まだ照合可能な UNKNOWN とを区別する。
          // まだ実行中かもしれないのは後者だけである。
          return {
            state: isTerminalUnknownRejection(cause) ? 'abandoned' : 'unknown',
          };
      }
      throw cause;
    }
    if (response['executionCallId'] !== id)
      throw new Error('Runtime execution identity changed.');
    const status = object(response['status']);
    const state = status['state'];
    if (
      typeof state !== 'string' ||
      !['prepared', 'executing', 'cancel_requested', 'settled'].includes(state)
    )
      throw new Error('Runtime execution outcome is unknown.');
    const result = status['result'];
    if (
      state === 'settled' &&
      result &&
      typeof result === 'object' &&
      !Array.isArray(result)
    ) {
      this.readToolResult(id, result);
    }
    const executionStatus =
      state === 'settled' &&
      typeof result === 'object' &&
      result !== null &&
      typeof (result as Record<string, unknown>)['executionStatus'] === 'string'
        ? ((result as Record<string, unknown>)['executionStatus'] as string)
        : undefined;
    return {
      state: state as HostedBrokerExecutionState,
      ...(executionStatus === undefined ? {} : { executionStatus }),
    };
  }

  // 【補足】確定済みの Shell 実行結果を、そのバインディング世代とともに読み戻す（リカバリー用）。
  // - not-found なら undefined
  // - プロトコル版・両セッション ID・実行 ID・バインディング・世代・settled 状態のいずれかが不一致なら例外
  // - 結果に capture（出力キャプチャ）が無い旧形式（Legacy）なら、形だけ厳密に検証して undefined を返す
  // - capture があれば parseToolResultEnvelope() で解析して返す
  async readSettledShellResult(
    id: string,
  ): Promise<
    { bindingGeneration: string; result: ToolResultEnvelope } | undefined
  > {
    let response: Record<string, unknown>;
    try {
      response = await this.request(`/executions/${encodeURIComponent(id)}`);
    } catch (cause) {
      if (
        cause instanceof HostedWorkspaceBrokerRejection &&
        cause.status === 404 &&
        cause.code === 'runtime_execution_not_found'
      )
        return undefined;
      throw cause;
    }
    const generation = response['bindingGeneration'];
    const bindingId = response['runtimeBindingId'];
    const status = object(response['status']);
    if (
      response['protocolVersion'] !== 1 ||
      response['harnessSessionId'] !== this.identity.harnessSessionId ||
      response['runtimeSessionId'] !== this.identity.runtimeSessionId ||
      response['executionCallId'] !== id ||
      typeof bindingId !== 'string' ||
      !bindingId ||
      typeof generation !== 'string' ||
      !/^[1-9][0-9]{0,18}$/u.test(generation) ||
      BigInt(generation) > 2n ** 63n - 1n ||
      status['state'] !== 'settled'
    ) {
      throw new Error(
        'Original Shell result is not settled under its binding.',
      );
    }
    const result = this.readToolResult(id, status['result']);
    if (!('capture' in result)) {
      const error = 'error' in result ? object(result['error']) : undefined;
      if (
        Object.keys(result).some(
          (key) => !['executionStatus', 'responseParts', 'error'].includes(key),
        ) ||
        typeof result['executionStatus'] !== 'string' ||
        !['success', 'error', 'cancelled', 'not_started'].includes(
          result['executionStatus'],
        ) ||
        !Array.isArray(result['responseParts']) ||
        (error &&
          (Object.keys(error).some(
            (key) => !['message', 'type'].includes(key),
          ) ||
            typeof error['message'] !== 'string' ||
            !error['message'] ||
            ('type' in error &&
              (typeof error['type'] !== 'string' || !error['type']))))
      )
        throw new Error('Legacy Shell result is invalid.');
      return undefined;
    }
    return {
      bindingGeneration: generation,
      result: parseToolResultEnvelope(result),
    };
  }

  /**
   * Read-only never-started proof component for one background dispatch. A
   * definitive not-found is terminal evidence only after the caller has
   * established that no pending start can still admit the process row, such
   * as a reload boundary or a successful Broker cancellation barrier.
   *
   * 日本語
   * 1 つのバックグラウンドディスパッチについて「一度も開始されていない」ことを証明するための、読み取り専用の
   * 構成要素。確定的な not-found が終端の証拠になるのは、保留中の開始がもはやプロセス行を受け入れ得ないこと
   * （リロード境界や、Broker のキャンセル障壁の成功など）を呼び出し元が確立した後だけである。
   * 【補足】バックグラウンドプロセスの実行 ID は `${executionCallId}:process` で、status() を流用して読む。
   */
  async backgroundProcessStatus(
    executionCallId: string,
  ): Promise<{ state: string } | undefined> {
    return this.status(`${executionCallId}:process`);
  }

  // 【補足】Shell 実行（v2）の受領通知。受領証から必要な 4 フィールドだけを抜き出して送る。
  async acknowledge(id: string, receipt: LocalShellReceipt): Promise<void> {
    const path = `/executions/${encodeURIComponent(id)}:acknowledge`;
    const body = {
      receipt: {
        executionCallId: receipt.executionCallId,
        manifest: receipt.manifest,
        deliveryStatus: receipt.deliveryStatus,
        historyRevision: receipt.historyRevision,
      },
    };
    let response: Record<string, unknown>;
    try {
      response = await this.request(path, body);
    } catch (cause) {
      // The acknowledgement runs after every durable record is committed, so
      // a lost reply is replayed the way prepare() replays its reservation:
      // the runtime deduplicates an identical receipt.
      // 受領通知はすべての永続レコードがコミットされた後に行うので、応答が失われた場合は prepare() が
      // 予約を再送するのと同じ方法で再送する。Runtime は同一の受領証を重複排除する。
      if (
        !(cause instanceof TypeError) &&
        !(cause instanceof DOMException && cause.name === 'TimeoutError')
      )
        throw cause;
      response = await this.request(path, body);
    }
    if (
      response['executionCallId'] !== id ||
      response['acknowledged'] !== true
    ) {
      throw new Error(
        'Runtime did not acknowledge the original Shell receipt.',
      );
    }
  }

  /**
   * #13930 R1-2: the read-only inventory of this Harness Session's Runtime
   * Sessions that a live hold row still pins — the read a reloaded Harness
   * makes to restore the close's drain obligation after a restart.
   *
   * 日本語
   * #13930 R1-2: この Harness セッションの Runtime セッションのうち、まだ生きている保持（hold）行が
   * 固定しているものの読み取り専用一覧。再起動後に再ロードされた Harness が、close の drain 義務を
   * 復元するために行う読み取りである。
   */
  async activeHoldRuntimeSessionIds(): Promise<string[]> {
    const response = await this.harnessRequest(
      '/tool-sessions:active-holds',
      {},
    );
    const ids = response['heldRuntimeSessionIds'];
    if (
      !Array.isArray(ids) ||
      ids.some(
        // The close's drain re-maps each entry through
        // hostedRuntimeSessionId, so the answer must already sit in its
        // idempotent path-safe shape; anything else would drain wrong. The
        // fixed-point check asks that mapping directly rather than copying
        // its predicate, so the two can never drift apart (#13986 R1-6).
        // close の drain は各エントリを hostedRuntimeSessionId で再マッピングするので、回答は既に
        // 冪等でパス安全な形になっていなければならない。そうでなければ誤った対象を drain してしまう。
        // この不動点チェックは、述語をコピーする代わりにそのマッピング自体に問い合わせるので、
        // 両者がずれることは決してない（#13986 R1-6）。
        (id) => typeof id !== 'string' || hostedRuntimeSessionId(id) !== id,
      )
    )
      throw new Error('Runtime Broker active-holds answer is invalid.');
    return ids;
  }

  // 【補足】Runtime セッションのリースを完全に解放する。bindingId/generation を指定すると、その
  // バインディングに対する後始末であることを Broker に検証させる。drain: true なら残っている処理を
  // 掃除してから解放する。`'bindingId' in options` は in 演算子によるユニオン型の絞り込み。
  async release(
    options?:
      | { bindingId: string; generation: string; readonly drain?: boolean }
      | { readonly drain?: boolean },
  ): Promise<void> {
    const expected = options && 'bindingId' in options ? options : undefined;
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}:release`,
      {
        ...(expected
          ? {
              cleanupBindingId: expected.bindingId,
              cleanupGeneration: expected.generation,
            }
          : {}),
        ...(options?.drain === true ? { drain: true } : {}),
      },
    );
    if (response['released'] !== true)
      throw new Error('Runtime Session release is unconfirmed.');
    this.leaseAcquired = false;
  }

  // Frees only the Workspace execution mount: unlike release(), the
  // Runtime Session keeps its READY identity for the recovery fleet — a
  // recovery-blocked turn hands its mount back through here (#13800),
  // never through a full release, whose RELEASED-forever verdict would
  // strand the Session's later runtime recovery outright.
  //
  // 日本語
  // Workspace の実行マウントだけを解放する。release() と違い、Runtime セッションはリカバリー用に
  // READY のアイデンティティを保つ。リカバリーがブロックされたターンはマウントをここから返却する（#13800）。
  // 完全な release を使うと「永久に RELEASED」という判定になり、セッションの後の Runtime リカバリーが
  // 完全に行き詰まってしまうため、決してそちらは使わない。
  // 【補足】拒否された場合の扱いは fencedMountHandback() を参照。
  async releaseMount(mountClaimId: string): Promise<void> {
    const response = await this.request(
      `/tool-sessions/${encodeURIComponent(this.identity.runtimeSessionId)}:release-mount`,
      { mountClaimId },
    );
    if (response['mountReleased'] !== true)
      throw new Error('Runtime Session mount release is unconfirmed.');
  }

  /**
   * Harness-scoped routes carry and answer no Runtime Session identity:
   * the request omits the id and the response check skips its echo, so a
   * new harness-scoped caller cannot forget to exempt itself (#13986 R1-5).
   *
   * 日本語
   * Harness スコープのルートは Runtime セッションのアイデンティティを運ばず、答えもしない。要求は ID を
   * 省略し、応答チェックはそのエコーの確認を省くので、新しい Harness スコープの呼び出し元がこの例外扱いを
   * 付け忘れることはない（#13986 R1-5）。
   */
  private harnessRequest(
    path: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.request(path, body, true);
  }

  // 【補足】実行状態の GET。通信失敗を HostedWorkspaceBrokerTransportError に包み、Broker の拒否と区別できるようにする。
  private async pollExecution(path: string): Promise<Record<string, unknown>> {
    try {
      return await this.request(path);
    } catch (cause) {
      if (isBrokerTransportFailure(cause))
        throw new HostedWorkspaceBrokerTransportError(cause);
      throw cause;
    }
  }

  // 【補足】Broker への HTTP 要求の共通処理。手順:
  // 1. URL `/internal/runtime-broker/v1<path>` を組み立て、protocolVersion・requestId（UUID）・
  //    セッション ID（harness スコープなら harnessSessionId のみ）を body に混ぜる
  // 2. body が無ければ GET とし、それらのフィールドをクエリ文字列に載せる。あれば POST で JSON 送信
  // 3. Bearer トークンと、ライフサイクル操作中なら X-Qwen-Lifecycle-* ヘッダーを付ける。
  //    リダイレクトは拒否（redirect: 'error'）、30 秒でタイムアウト（AbortSignal.timeout）
  // 4. 応答本文をストリームで読み、maximumResponseBytes（既定 2 MiB）を超えたら読み取りを中止して例外
  // 5. 非 2xx なら HostedWorkspaceBrokerRejection を投げる
  // 6. 成功時はプロトコル版とセッション ID のエコーが一致することを確認する（取り違え防止）
  private async request(
    path: string,
    body?: Record<string, unknown>,
    harnessScoped = false,
    maximumResponseBytes = 2 * 1024 * 1024,
  ): Promise<Record<string, unknown>> {
    const url = new URL(`/internal/runtime-broker/v1${path}`, this.baseUrl);
    const fields = {
      protocolVersion: 1,
      requestId: randomUUID(),
      ...(harnessScoped
        ? { harnessSessionId: this.identity.harnessSessionId }
        : this.identity),
      ...body,
    };
    if (!body)
      for (const [key, value] of Object.entries(fields))
        url.searchParams.set(key, String(value));
    const authority = this.options.lifecycleAuthority?.();
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${this.options.token}`,
        'Content-Type': 'application/json',
        ...(authority
          ? {
              'X-Qwen-Lifecycle-Operation-Id': authority.operationId,
              'X-Qwen-Lifecycle-Claim-Generation': String(
                authority.claimGeneration,
              ),
            }
          : {}),
      },
      ...(body ? { body: JSON.stringify(fields) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.body) throw new Error('Runtime Broker returned no body.');
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.length;
        if (length > maximumResponseBytes) {
          await reader.cancel();
          throw new Error('Runtime Broker response exceeds its limit.');
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }
    const parsed = object(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (!response.ok) {
      const details = parsed['details'];
      throw new HostedWorkspaceBrokerRejection(
        response.status,
        parsed['code'],
        details && typeof details === 'object' && !Array.isArray(details)
          ? (details as Record<string, unknown>)
          : undefined,
        typeof parsed['error'] === 'string' ? parsed['error'] : undefined,
      );
    }
    if (
      parsed['protocolVersion'] !== 1 ||
      parsed['harnessSessionId'] !== this.key.sessionId ||
      // Harness-scoped routes answer no Runtime Session identity.
      // Harness スコープのルートは Runtime セッションのアイデンティティを返さない（だから確認しない）。
      (!harnessScoped &&
        parsed['runtimeSessionId'] !== this.identity.runtimeSessionId)
    )
      throw new Error('Runtime Broker response identity changed.');
    return parsed;
  }
}

/** The settled result of an execution status, in Tool v2's shape. （実行状態の確定結果を、Tool v2 の形で返す） */
// 【補足】executionStatus が既知の 4 値であることを検証し、responseParts が無ければ空配列で補う。
function settledResult(
  status: Record<string, unknown>,
): ManagedToolResultPayload {
  const result = object(status['result']);
  if (
    !['success', 'error', 'cancelled', 'not_started'].includes(
      String(result['executionStatus']),
    ) ||
    (result['responseParts'] !== undefined &&
      !Array.isArray(result['responseParts']))
  )
    throw new Error('Runtime execution result is invalid.');
  return {
    ...result,
    responseParts: result['responseParts'] ?? [],
  } as unknown as ManagedToolResultPayload;
}

/**
 * The Broker admits only path-safe Runtime Session ids, while a wake
 * turn's id is an input id (`arun_…:input`, `<monitor>:notify:<n>`):
 * such an id is mapped to a stable path-safe digest instead of being
 * refused at acquire. The mapped form is path-safe itself, so layering
 * this over an id that was already mapped stays idempotent.
 *
 * 日本語
 * Broker はパス安全な Runtime セッション ID しか受け付けないが、起床（wake）ターンの ID は入力 ID
 * （`arun_…:input`、`<monitor>:notify:<n>`）である。そのような ID は acquire で拒否されるのではなく、
 * 安定したパス安全なダイジェストに対応付けられる。対応付け後の形自体もパス安全なので、既に対応付け済みの
 * ID にこれを重ねて適用しても結果は変わらない（冪等）。
 * 【補足】例: 'abc-1' はそのまま、'arun_x:input' は 'wake-<SHA-256 16 進>' になる。
 * ID が '.' そのもの、または '..' を含む場合は、パストラバーサル防止のため必ずハッシュ化する。
 */
export function hostedRuntimeSessionId(promptId: string): string {
  return /^[A-Za-z0-9._-]{1,512}$/.test(promptId) &&
    promptId !== '.' &&
    !promptId.includes('..')
    ? promptId
    : `wake-${createHash('sha256').update(promptId).digest('hex')}`;
}
