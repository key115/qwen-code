/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッションにおける MCP（Model Context Protocol）サーバー連携の
// 状態機械 HostedMcpSession を実装する。MCP サーバーの「構成（configuration）」と、
// ツール呼び出し・リソース読み出しなどの「操作（operation）」を、セッションのジャーナル
// （extension record の 'mcp_configuration' / 'mcp_operation' ドメイン）に永続記録しながら、
// HostedWorkspaceBroker（hosted-workspace-broker.ts）経由でワークスペースのランタイムへ配送する。
// 永続記録を先に書いてから実行する（intent → dispatch_started → settled）ことで、
// プロセスが途中で落ちても再起動後に「どこまで進んだか」を照合・復旧（reconcile）できる。
// 主な呼び出し元:
// - hosted-harness-session/configuration-routes.ts / session-open.ts: new HostedMcpSession(...) と構成変更
// - hosted-workspace-tool-turn.ts: tools() / toolInput() / refresh() でモデルに MCP ツールを公開・実行
// - hosted-harness-session/session-suspension.ts / lifecycle-routes.ts: suspend() / close()
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FunctionDeclaration } from '@google/genai';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ManagedSessionKey } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ExtensionRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { parseHookExecution } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import {
  parseMcpConfiguration,
  parseMcpOperation,
  type McpConfiguration,
  type McpOperation,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-record.js';
import {
  MANAGED_MCP_TOOL,
  type ManagedMcpCatalog,
  type ManagedMcpControl,
  type ManagedMcpInvoke,
  type ManagedMcpOperationView,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  fencedMountHandback,
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
  type HostedWorkspaceBrokerOptions,
} from './hosted-workspace-broker.js';
import { waitForTurn } from './hosted-turn-wait.js';

// 【補足】MCP を使う Hosted セッションのツールプロファイル名。session-state.ts の toolProfile や
// lifecycle-routes.ts / configuration-routes.ts の分岐で参照される。
export const HOSTED_MCP_PROFILE = 'hosted-workspace-mcp/1';

// 【補足】ピン解析関数と型を hosted-mcp-definitions.ts から再エクスポートする（呼び出し側は
// このモジュールだけを import すればよい）。下の import は同ファイル内で型を使うためのもの。
export {
  parseHostedMcpServers,
  type HostedMcpServerPin,
} from './hosted-mcp-definitions.js';
import { type HostedMcpServerPin } from './hosted-mcp-definitions.js';
import type {
  HostedMcpSettings,
  HostedMcpSelection,
  HostedMcpCommandStatus,
} from './hosted-mcp-settings.js';

// 【補足】値を JSON 化した SHA-256 の 16 進文字列。ID 生成・同一性比較・contentDigest に使う。
function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const DURABLE_MCP_OWNER_PREFIX = 'mcp-';

/**
 * The MCP owner named after the durable configuration ids. Every load of the
 * same records recomputes it, so a terminal release tombstones the id the next
 * load must re-acquire. One builder for the producer, beside the predicate
 * that recognises it.
 *
 * 日本語
 * 永続化された構成 ID 群から名付けられる MCP オーナー（owner）ID。同じレコードを読み込むたびに
 * 再計算されるので、終端的な解放（terminal release）は次回の読み込みが再取得しなければならない
 * ID を墓標（tombstone）化してしまう。生成側はこの 1 つのビルダーに統一し、それを判定する
 * 述語（isHostedDurableMcpOwner）の隣に置く。
 * 【補足】ID は 'mcp-' + sha256([sessionKey, 構成 ID 群のダイジェスト])。
 */
export function hostedDurableMcpOwnerId(
  sessionKey: ManagedSessionKey,
  configurationIdsDigest: string | undefined,
): string {
  return `${DURABLE_MCP_OWNER_PREFIX}${digest([sessionKey, configurationIdsDigest])}`;
}

/**
 * Recognises an id built by `hostedDurableMcpOwnerId`. Only trustworthy for
 * ids the Harness constructed, never for a client-chosen input id.
 *
 * 日本語
 * `hostedDurableMcpOwnerId` で作られた ID かどうかを判定する。ハーネス自身が組み立てた ID に
 * 対してのみ信頼でき、クライアントが選んだ入力 ID には使ってはならない（接頭辞を偽装できるため）。
 * 【補足】呼び出し元: hosted-harness-session/runtime-ownership.ts、hosted-approval-continuation.ts、
 * hosted-action-parking.ts。
 */
export function isHostedDurableMcpOwner(runtimeSessionId: string): boolean {
  return runtimeSessionId.startsWith(DURABLE_MCP_OWNER_PREFIX);
}

// 【補足】以下はこのモジュールが投げる例外クラス:
// - HostedMcpRecoveryRequiredError: 永続記録と実状態が食い違う/結果不明などで、元の操作の照合
//   （reconciliation）が必要な状態。呼び出し側はリカバリー処理に回す。
// - HostedMcpConflictError: 構成変更の同時実行・ID やリビジョンの衝突（HTTP 409 相当【推測】）。
// - HostedMcpConnectionQuotaError: ランタイム側の MCP 接続数上限に達した。
export class HostedMcpRecoveryRequiredError extends Error {
  constructor() {
    super('MCP requires reconciliation of its original operation.');
  }
}

export class HostedMcpConflictError extends Error {}

export class HostedMcpConnectionQuotaError extends Error {
  constructor() {
    super('managed_mcp_connection_quota');
  }
}

// 【補足】Exclude<Union, X> は「ユニオン型から X に代入可能なメンバーを除いた型」。
// ここでは MCP 呼び出し要求のうち tool_call 以外（リソース読み出し・プロンプト取得など）を表す。
type ResourceRequest = Exclude<
  ManagedMcpInvoke['request'],
  { kind: 'tool_call' }
>;

// 【補足】1 セッション分の MCP 状態を管理するクラス。主な状態フィールド:
// - broker: ワークスペースランタイムへの窓口（マウント取得・制御メッセージ送信）
// - ready: 初期化（initialize / installExtensionServers）の Promise。失敗したら undefined に戻して再試行可能にする
// - initializing / refreshing / configuring: 進行中の作業を示すフラグ・カウンタ。並行操作の衝突検出と
//   mountHandback() の「作業が確定済みか」の判断に使う
// - acquired / ownerReady: ブローカー上のオーナー（マウント）を取得済みか / 再利用可能な状態か
// - settings: ユーザーが管理画面等で選択した MCP サーバー設定（無ければ admissionServers を使う）
export class HostedMcpSession {
  readonly broker: HostedWorkspaceBroker;
  private ready?: Promise<void>;
  private initializing = false;
  private refreshing = 0;
  private readonly configuring = new Set<string>();
  private acquired = false;
  private ownerReady = false;
  private settings?: HostedMcpSettings;

  /**
   * Whether this Session's MCP owner currently holds the Workspace
   * mount — the tool turn must not mistake that hold for its own
   * acquisition-free state when a foreground child would need the mount.
   *
   * 日本語
   * このセッションの MCP オーナーが現在ワークスペースのマウントを保持しているか。フォアグラウンドの
   * 子プロセスがマウントを必要とするとき、ツールターン側がこの保持を「自分は何も取得していない状態」
   * と取り違えてはならないため公開している。
   */
  get mountHeld(): boolean {
    return this.acquired;
  }

  /**
   * The recovery-blocked turn's handback of this Session-scoped mount
   * (#13800), under the claim of the acquire that holds it now. Only MCP
   * work proven settled lets it go — the Broker cannot see an MCP
   * operation, nor a Hook run that shares this owner (`hookWorkUnproven`)
   * — and its next acquire claims the mount again (a lookup that finds it
   * gone re-acquires). The owner stays booked as acquired, so the close
   * still runs the full release.
   *
   * 日本語
   * リカバリーでブロックされたターンが、このセッションスコープのマウントを返却（handback）する
   * ための関数を返す（#13800）。現在マウントを保持している取得（acquire）のクレームの下で行う。
   * 確定済みと証明された MCP 作業だけが返却を許す —— ブローカーは MCP 操作も、このオーナーを共有する
   * Hook 実行（`hookWorkUnproven`）も見えないため —— そして次の取得で再びマウントを要求する
   * （マウントが無くなったと分かった参照は再取得する）。オーナーは取得済みとして記録されたままなので、
   * close では完全な解放処理が実行される。
   * 【補足】クレームが無ければ undefined。返す関数は、初期化・更新・構成変更中、リカバリー要、
   * または Hook 作業が未確定なら例外を投げる。呼び出し元は hosted-workspace-tool-turn.ts。
   */
  mountHandback(
    hookWorkUnproven: () => boolean,
  ): (() => Promise<void>) | undefined {
    const claim = this.broker.mountClaim();
    if (claim === undefined) return undefined;
    return async () => {
      if (
        this.initializing ||
        this.refreshing > 0 ||
        this.configuring.size > 0 ||
        this.recoveryBlocked ||
        hookWorkUnproven()
      )
        throw new Error('MCP work on the Workspace mount is unproven.');
      await this.broker.releaseMount(claim);
    };
  }

  // 【補足】grantsRenewed: 起動後最初の acquireOwner() で構成レコードを再コミットし、
  //   操作グラント（権限トークン）のオーナーを新しいライターに更新したか。
  // revalidating: 再検証（revalidate）付きディスカバリーが必要な構成 ID の集合。
  // bindings: 構成 ID → (構成, カタログ)。過去の構成も含み、toolInput() でツール名から逆引きする。
  // catalogs: サーバー ID → 最新の (構成, カタログ)。モデルに公開するツール一覧の元。
  // extensionServers: 拡張機能（extension）経由で指定されたサーバー群。設定されていればこれが優先。
  private grantsRenewed = false;
  private readonly revalidating = new Set<string>();
  private readonly bindings = new Map<
    string,
    { configuration: McpConfiguration; catalog: ManagedMcpCatalog }
  >();
  private readonly catalogs = new Map<
    string,
    { configuration: McpConfiguration; catalog: ManagedMcpCatalog }
  >();
  private extensionServers?: readonly HostedMcpServerPin[];

  constructor(
    private readonly options: HostedWorkspaceBrokerOptions,
    private readonly session: ManagedSession,
    private readonly admissionServers: readonly HostedMcpServerPin[],
    settings?: HostedMcpSettings,
    sharedBroker?: HostedWorkspaceBroker,
    extensionView = false,
  ) {
    // 【補足】コンストラクタの処理:
    // 1. 解放済みでない構成レコードのオーナー ID を集め、2 つ以上あれば不整合としてリカバリー要。
    // 2. MCP 構成が無く settings がある場合、Hook 実行レコードのオーナー ID を流用候補にする
    //    （Hook と MCP が同じブローカーオーナーを共有するため）。
    // 3. ブローカーを共有するか新規作成する。オーナー ID は
    //    既存の構成オーナー → Hook オーナー → 構成 ID 群から決定的に計算した ID の順に選ぶ。
    this.settings = settings;
    if (extensionView) this.extensionServers = admissionServers;
    const configurations = this.configurations();
    const owners = new Set(
      configurations
        .filter((entry) => entry.releaseState !== 'released')
        .map((entry) => entry.runtimeSessionId),
    );
    if (owners.size > 1) throw new HostedMcpRecoveryRequiredError();
    const hookOwner =
      settings && !owners.size
        ? session.authority
            .extensionRecordsInDomain('hook_execution')
            .filter((entry) => entry.run.runtime !== null)
            .map((entry) => parseHookExecution(entry.record).runtimeSessionId)
            .at(-1)
        : undefined;
    this.acquired = owners.size > 0 || sharedBroker?.acquired === true;
    const previous = configurations.length
      ? digest(
          configurations.map((entry) => entry.configurationId).sort(),
        ).slice(0, 32)
      : undefined;
    this.broker =
      sharedBroker ??
      new HostedWorkspaceBroker(
        options,
        session.authority.sessionHeader.sessionKey,
        owners.values().next().value ??
          hookOwner ??
          hostedDurableMcpOwnerId(
            session.authority.sessionHeader.sessionKey,
            previous,
          ),
      );
  }

  /**
   * A non-terminal discard (the extension-drain drop and the owner-moved swap)
   * releases the instance but leaves its rows 'drained' under the old owner:
   * releasing them at discard time could strand an apply that later fails and
   * leaves the durable active naming the previous revision (R14-1). Once a newer
   * bundle is durably active, though, those superseded rows would make the
   * reload's constructor see owners.size>1 over non-released rows and throw
   * (R15-3). At cold load, advance every drained row whose owner is NOT the
   * active bundle's owner to released. The active owner's own drained rows are
   * left untouched for the reload to re-initialize (R15-1), so a failed apply
   * (old owner still active) is never stranded.
   *
   * 日本語
   * 非終端の破棄（拡張機能ドレイン時の破棄や、オーナー移動時の差し替え）はインスタンスを解放するが、
   * そのレコードは旧オーナーの下で 'drained' のまま残す。破棄時点で解放してしまうと、後で失敗する
   * 適用（apply）が、永続上のアクティブ状態が前のリビジョンを指したまま取り残される恐れがあるため
   * （R14-1）。しかし新しいバンドルが永続的にアクティブになると、置き換えられたそれらのレコードのせいで
   * 再読み込み時のコンストラクタが「解放済みでないレコードのオーナーが 2 つ以上」と判断して例外を
   * 投げてしまう（R15-3）。そこでコールドロード時に、オーナーがアクティブバンドルのオーナーで
   * ない drained レコードをすべて released に進める。アクティブオーナー自身の drained レコードは
   * 再読み込みで再初期化するため触らない（R15-1）。これにより失敗した適用（旧オーナーがまだ
   * アクティブ）が取り残されることはない。
   * 【補足】呼び出し元: hosted-harness-session/configuration-routes.ts、session-open.ts。
   */
  static async releaseSupersededDrained(
    session: ManagedSession,
    activeOwnerId: string,
  ): Promise<void> {
    for (const entry of session.authority.extensionRecordsInDomain(
      'mcp_configuration',
    )) {
      const configuration = parseMcpConfiguration(entry.record);
      if (
        configuration.releaseState !== 'drained' ||
        configuration.runtimeSessionId === activeOwnerId
      )
        continue;
      const released = { ...configuration, releaseState: 'released' as const };
      await session.authority.commitExtensionRecord(
        {
          operation: 'commitMcpRecord',
          commandId: `${configuration.configurationId}:${entry.revision + 1}`,
          sessionKey: session.authority.sessionHeader.sessionKey,
          contentDigest: digest(released),
        },
        { domain: 'mcp_configuration', record: released },
        { class: 'trusted_entry' },
      );
    }
  }

  // 【補足】このセッションで使用が許可されたサーバーのピン一覧。拡張機能ビューならその一覧、
  // そうでなければアドミッション時のピンと settings のピンをサーバー ID で重複排除して合成する
  // （Map に後から入れたものが勝つので settings 側が優先）。
  get servers(): readonly HostedMcpServerPin[] {
    if (this.extensionServers) return this.extensionServers;
    return [
      ...new Map(
        [...this.admissionServers, ...(this.settings?.servers ?? [])].map(
          (pin) => [pin.serverId, pin],
        ),
      ).values(),
    ];
  }

  // 【補足】有効/無効の状態付きで「選択されている」サーバー一覧。settings があればそれを、
  // 無ければアドミッション時のピンをすべて enabled として返す。`'enabled' as const` は
  // 文字列リテラル型として扱わせるための指定（string に広がらないようにする）。
  get selectedServers(): readonly HostedMcpSelection[] {
    if (this.extensionServers)
      return this.extensionServers.map((pin) => ({
        ...pin,
        state: 'enabled' as const,
      }));
    return (
      this.settings?.servers ??
      this.admissionServers.map((pin) => ({
        ...pin,
        state: 'enabled' as const,
      }))
    );
  }

  get managementRevision(): number {
    return this.settings?.revision ?? 0;
  }

  private enabled(serverId: string): boolean {
    return this.selectedServers.some(
      (pin) => pin.serverId === serverId && pin.state === 'enabled',
    );
  }

  // 【補足】管理コマンド（MCP サーバーの有効化/無効化など）の進捗状態を、ジャーナル上の構成
  // レコードから算出する。
  // - 対象サーバーが無効化された場合: コマンドの意図（settings.sequence）より前に開かれた構成が
  //   すべて drained/released なら 'settled'、解放中や未確定のものがあれば 'recovery_required'。
  // - 有効化の場合: コマンドの operationId と同じ構成の run.state で failed / settled を判断し、
  //   構成が存在するが未確定、または解放中のものがあれば 'recovery_required'。
  // - それ以外は 'pending'。
  managementStatus(settings: HostedMcpSettings): HostedMcpCommandStatus {
    const { command } = settings;
    const configurations = this.configurations().filter(
      (entry) => entry.serverId === command.serverId,
    );
    let state: HostedMcpCommandStatus['state'] = 'pending';
    if (
      settings.servers.find((pin) => pin.serverId === command.serverId)
        ?.state !== 'enabled'
    ) {
      const beforeIntent = configurations.filter((entry) => {
        const openedBy = this.session.authority.extensionRecord(
          'mcp_configuration',
          entry.configurationId,
        )!.operationId;
        const event = this.session.authority
          .eventsInSequenceRange(1, this.session.authority.committedSequence)
          .find(
            (event) =>
              event.kind === 'domain.committed' &&
              event.payload['domain'] === 'mcp_configuration' &&
              event.payload['operationId'] === openedBy,
          );
        if (!event) throw new HostedMcpRecoveryRequiredError();
        return event.sequence < settings.sequence;
      });
      if (
        beforeIntent.every((entry) =>
          ['drained', 'released'].includes(entry.releaseState),
        )
      )
        state = 'settled';
      else if (
        beforeIntent.some(
          (entry) =>
            entry.releaseState === 'releasing' ||
            !['settled', 'failed', 'cancelled'].includes(entry.run.state),
        )
      )
        state = 'recovery_required';
    } else {
      const configuration = configurations.find(
        (entry) => entry.configurationId === command.operationId,
      );
      if (
        configuration?.run.state === 'failed' ||
        configuration?.run.state === 'cancelled'
      )
        state = 'failed';
      else if (configuration?.run.state === 'settled') state = 'settled';
      else if (
        configuration ||
        configurations.some((entry) => entry.releaseState === 'releasing')
      )
        state = 'recovery_required';
    }
    return {
      operationId: command.operationId,
      action: command.action,
      serverId: command.serverId,
      revision: settings.revision,
      state,
      ...(state === 'failed'
        ? { error: { code: 'managed_mcp_configuration_failed' } }
        : {}),
    };
  }

  // 【補足】MCP の初期化を（まだなら）開始し、完了を待つ。`??=` は「左辺が null/undefined の
  // ときだけ代入」する演算子で、初期化 Promise を 1 度だけ作って共有するために使っている。
  // 失敗したら ready を undefined に戻し、次回呼び出しで再試行できるようにする。
  // waitForTurn() は中断シグナル（AbortSignal）で待ちだけを打ち切る（処理自体は止めない）。
  // 呼び出し元: hosted-harness-session/turn.ts、hosted-workspace-tool-turn.ts。
  async ensureReady(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.configuring.size)
      throw new HostedMcpConflictError('MCP configuration is in progress.');
    this.ready ??= (
      this.extensionServers
        ? this.installExtensionServers(
            this.extensionServers,
            `extension-load-${digest(this.extensionServers).slice(0, 24)}`,
            signal,
          )
        : this.initialize(signal)
    ).catch((cause: unknown) => {
      this.ready = undefined;
      throw cause;
    });
    await waitForTurn(this.ready, signal);
  }

  // 【補足】拡張機能の構成変更に備えて、新しいサーバー一覧に含まれない（またはピンが変わった、
  // または forceServerId で強制指定された）構成をドレイン（接続解放）して released にし、
  // キャッシュ（catalogs / bindings）からも除く。以後は extensionServers ビューに切り替える。
  // 呼び出し元: hosted-harness-session/configuration-routes.ts。
  async drainForExtensionConfiguration(
    servers: readonly HostedMcpServerPin[],
    forceServerId?: string,
  ): Promise<void> {
    await this.reconcileEffects();
    const changed = this.configurations().filter(
      (entry) =>
        entry.releaseState !== 'released' &&
        (entry.serverId === forceServerId ||
          !servers.some(
            (pin) =>
              pin.serverId === entry.serverId &&
              pin.serverRevision === entry.serverRevision &&
              pin.definitionDigest === entry.run.definition?.definitionDigest,
          )),
    );
    await this.drainConfigurations(changed);
    for (const entry of changed) {
      const latest = this.configurations().find(
        (value) => value.configurationId === entry.configurationId,
      )!;
      if (latest.releaseState !== 'released')
        await this.commitConfiguration({ ...latest, releaseState: 'released' });
      this.catalogs.delete(entry.serverId);
      for (const [key, binding] of this.bindings)
        if (binding.configuration.serverId === entry.serverId)
          this.bindings.delete(key);
    }
    this.extensionServers = servers;
    this.settings = undefined;
  }

  // 【補足】拡張機能のサーバー一覧を適用してインストールし、ready を解決済みにする
  // （以後の ensureReady() は即座に戻る）。
  async enableExtensionConfiguration(
    servers: readonly HostedMcpServerPin[],
    operationId: string,
  ): Promise<void> {
    this.extensionServers = servers;
    this.settings = undefined;
    await this.installExtensionServers(servers, operationId);
    this.ready = Promise.resolve();
  }

  // 【補足】拡張機能のピンごとに、一致する確定済みアクティブ構成があれば再利用（未ロードなら
  // install でカタログを読み込む）し、無ければ operationId とサーバー ID から決定的な構成 ID を作って
  // configure() で新規構成する。決定的 ID にすることで、再試行時に同じレコードへ収束させる。
  private async installExtensionServers(
    servers: readonly HostedMcpServerPin[],
    operationId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    for (const pin of servers) {
      const matching = this.configurations()
        .filter(
          (entry) =>
            entry.serverId === pin.serverId &&
            entry.serverRevision === pin.serverRevision &&
            entry.run.definition?.definitionDigest === pin.definitionDigest &&
            entry.releaseState === 'active' &&
            entry.run.state === 'settled',
        )
        .at(-1);
      if (matching) {
        if (
          this.catalogs.get(pin.serverId)?.configuration.configurationId !==
          matching.configurationId
        )
          await this.install(pin, matching, undefined, undefined, signal);
        continue;
      }
      const id = `extension-mcp-${digest([operationId, pin.serverId]).slice(0, 48)}`;
      const previous = this.session.authority.extensionRecord(
        'mcp_configuration',
        id,
      );
      const revision = previous
        ? parseMcpConfiguration(previous.record).configRevision - 1
        : Math.max(
            0,
            ...this.configurations()
              .filter((entry) => entry.serverId === pin.serverId)
              .map((entry) => entry.configRevision),
          );
      await this.configure(id, pin, revision, signal);
    }
  }

  // 【補足】各サーバーのツールカタログを最新化する（ターンの開始時などに呼ばれる）。
  // 手順:
  // 1. ensureReady() とオーナー取得
  // 2. 各カタログについて 'mcp-discover' をランタイムへ送り、カタログを再取得
  // 3. 途中で構成変更が始まった・カタログが差し替わった場合は中断/スキップ
  // 4. カタログが変わっていなければ何もしない。変わっていれば新しい構成として configure() し直す
  // 5. バインディング衝突や（再検証時の）retiring エラーなら、置き換え成功後に古い構成を retire する
  async refresh(signal?: AbortSignal): Promise<void> {
    this.refreshing++;
    try {
      signal?.throwIfAborted();
      await this.ensureReady(signal);
      signal?.throwIfAborted();
      await this.acquireOwner();
      for (const { configuration, catalog } of this.catalogs.values()) {
        signal?.throwIfAborted();
        if (this.configuring.has(catalog.serverId))
          throw new Error('Runtime MCP configuration is in progress.');
        const revalidate = this.revalidating.has(configuration.configurationId);
        const response = await this.dispatch(
          {
            kind: 'mcp-discover',
            sessionKey: this.key,
            operationId: randomUUID(),
            serverId: catalog.serverId,
            serverRevision: catalog.serverRevision,
            connectionGeneration: catalog.connectionGeneration,
            ...(revalidate ? { revalidate: true as const } : {}),
            grant: this.grant(
              'mcp_configuration',
              configuration.configurationId,
            ),
          },
          signal,
        );
        signal?.throwIfAborted();
        if (this.configuring.has(catalog.serverId))
          throw new Error('Runtime MCP configuration is in progress.');
        if (
          this.catalogs.get(catalog.serverId)?.configuration.configurationId !==
          configuration.configurationId
        )
          continue;
        if (response.state !== 'settled')
          throw new Error('Runtime MCP discovery failed.');
        this.revalidating.delete(configuration.configurationId);
        if (response.catalog && digest(response.catalog) === digest(catalog))
          continue;
        if (
          response.error &&
          !['managed_mcp_retiring', 'managed_mcp_binding_conflict'].includes(
            response.error.code,
          )
        )
          throw new Error('Runtime MCP discovery failed.');
        await this.configure(
          randomUUID(),
          {
            serverId: catalog.serverId,
            serverRevision: catalog.serverRevision,
            definitionDigest: catalog.definitionDigest,
          },
          Math.max(
            ...this.configurations()
              .filter((entry) => entry.serverId === catalog.serverId)
              .map((entry) => entry.configRevision),
          ),
          signal,
        );
        // Retired only after the replacement lands: a refused replacement
        // leaves the row active so the next load can try again.
        // 日本語: 古い構成の引退（retire）は置き換えが成功した後にだけ行う。置き換えが拒否された
        // 場合はレコードをアクティブのまま残し、次回の読み込みで再試行できるようにする。
        if (
          response.error?.code === 'managed_mcp_binding_conflict' ||
          (revalidate && response.error?.code === 'managed_mcp_retiring')
        )
          await this.retire(configuration.configurationId);
      }
    } finally {
      this.refreshing--;
    }
  }

  // 【補足】構成をドレインしてから released にする（その構成の接続を完全に手放す）。
  private async retire(configurationId: string): Promise<void> {
    const current = () =>
      this.configurations().find(
        (entry) => entry.configurationId === configurationId,
      )!;
    await this.drainConfigurations([current()]);
    await this.commitConfiguration({ ...current(), releaseState: 'released' });
  }

  // 【補足】通常（拡張機能でない）経路の初期化。有効な各サーバーについて、ジャーナル上の構成履歴から
  // 失敗/キャンセル以外の最新構成を探し、その実効定義（effective）でインストールする。
  // 最新が released なら previous は渡さず新規行として作り直す。管理コマンドが未確定ならリカバリー要。
  private async initialize(signal?: AbortSignal): Promise<void> {
    this.initializing = true;
    try {
      if (
        this.settings &&
        this.managementStatus(this.settings).state !== 'settled'
      )
        throw new HostedMcpRecoveryRequiredError();
      for (const pin of this.selectedServers.filter(
        (entry) => entry.state === 'enabled',
      )) {
        signal?.throwIfAborted();
        const history = this.session.authority
          .extensionRecordsInDomain('mcp_configuration')
          .map((entry) => parseMcpConfiguration(entry.record))
          .filter((entry) => entry.serverId === pin.serverId)
          .sort((a, b) => a.configRevision - b.configRevision);
        const latest = history
          .filter((entry) => !['failed', 'cancelled'].includes(entry.run.state))
          .at(-1);
        const previous =
          latest?.releaseState === 'released' ? undefined : latest;
        const effective = latest?.run.definition;
        await this.install(
          effective
            ? {
                serverId: pin.serverId,
                serverRevision: effective.definitionRevision,
                definitionDigest: effective.definitionDigest,
              }
            : pin,
          previous,
          randomUUID(),
          (history.at(-1)?.configRevision ?? 0) + 1,
          signal,
        );
      }
    } finally {
      this.initializing = false;
    }
  }

  // 【補足】1 サーバーの構成を作成（または再開）する。楽観的同時実行制御（expectedRevision）で
  // 衝突を検出する。
  // - 同じ operationId の既存レコードがあれば、内容が一致するか確認して install を再開（冪等）。
  // - 無ければ現在のリビジョンが expectedRevision と一致し、同サーバーに未確定構成がないことを
  //   確認してから新規 install する。
  // configuring セットでサーバー単位の排他を行い、finally で必ず解除する。
  async configure(
    operationId: string,
    pin: HostedMcpServerPin,
    expectedRevision: number,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (this.initializing || this.configuring.has(pin.serverId))
      throw new HostedMcpConflictError('MCP configuration is in progress.');
    this.configuring.add(pin.serverId);
    try {
      if (!this.servers.some((server) => server.serverId === pin.serverId))
        throw new Error('MCP server is not allowed by this Session.');
      if (
        this.settings &&
        !this.selectedServers.some(
          (server) =>
            server.state === 'enabled' &&
            server.serverId === pin.serverId &&
            server.serverRevision === pin.serverRevision &&
            server.definitionDigest === pin.definitionDigest,
        )
      )
        throw new Error('MCP server is not selected by this Session.');
      const previous = this.session.authority.extensionRecord(
        'mcp_configuration',
        operationId,
      );
      if (previous) {
        const saved = parseMcpConfiguration(previous.record);
        if (
          saved.serverId !== pin.serverId ||
          saved.serverRevision !== pin.serverRevision ||
          saved.run.definition?.definitionDigest !== pin.definitionDigest ||
          saved.configRevision !== expectedRevision + 1
        )
          throw new HostedMcpConflictError(
            'MCP configuration identity conflicts.',
          );
        await this.install(pin, saved, undefined, undefined, signal);
        return;
      }
      const currentRevision = Math.max(
        0,
        ...this.configurations()
          .filter((entry) => entry.serverId === pin.serverId)
          .map((entry) => entry.configRevision),
      );
      if (currentRevision !== expectedRevision)
        throw new HostedMcpConflictError(
          'MCP configuration revision conflicts.',
        );
      if (
        this.configurations().some(
          (entry) =>
            entry.serverId === pin.serverId &&
            !['settled', 'failed', 'cancelled'].includes(entry.run.state),
        )
      )
        throw new HostedMcpRecoveryRequiredError();
      try {
        await this.install(
          pin,
          undefined,
          operationId,
          expectedRevision + 1,
          signal,
        );
      } catch (cause) {
        this.ready = undefined;
        throw cause;
      }
    } finally {
      this.configuring.delete(pin.serverId);
    }
  }

  // 【補足】構成のインストール本体（このクラスの中核）。永続記録を先に書く「先行書き込み」方式:
  // 1. previous が drained/released なら新しい行として作り直す（下の英語コメント参照）。
  // 2. 新規なら run.execution='intent'（実行予定）で構成レコードをコミット。
  // 3. intent なら、オーナー取得 → 'dispatch_started' をコミット → 'mcp-configure' をランタイムへ送信。
  //    既に送信済み（intent 以外）なら lookup() で結果だけ問い合わせる。
  // 4. 結果が settled でなければ waiting / recovery_blocked を記録してリカバリー要の例外。
  // 5. エラーやカタログ無しなら failed を記録して例外（接続数上限は専用例外）。
  // 6. カタログが期待するピン・リビジョンと一致するか検証し、カタログをリソースとして保存
  //    （既存ならダイジェスト比較）して settled をコミット。
  // 7. メモリ上の catalogs / bindings を更新し、同オーナーの古い drained 行を released にする。
  private async install(
    pin: HostedMcpServerPin,
    previous?: McpConfiguration,
    operationId: string = randomUUID(),
    configRevision = 1,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    let configuration: McpConfiguration;
    let operation: ManagedMcpOperationView;
    if (
      previous?.releaseState === 'drained' ||
      previous?.releaseState === 'released'
    ) {
      // A non-terminal close leaves the row 'drained', a resting state nothing
      // else consumes; the journal's one legal exit is 'released' and nothing
      // admits released->active (R15-1). So start a FRESH row under the SAME
      // runtimeSessionId rather than reopening: advance a drained predecessor to
      // released first, then reinstall. A 'released' predecessor is a prior
      // cycle's advance — the extension path resolves the deterministic id back
      // to it on the NEXT reload, so it must also reinstall fresh instead of
      // aborting (R16 fix-induced), exactly as initialize() neutralises a
      // released previous. The fresh active row keeps the owner id the reload
      // derives; only marking every row released with nothing active left would
      // strand the deterministic owner.
      // 日本語: 非終端の close はレコードを 'drained' のまま残すが、これは他の何も消費しない休止状態で
      // あり、ジャーナル上の唯一の合法な出口は 'released'、released→active を許すものは無い（R15-1）。
      // そのため再オープンするのではなく、同じ runtimeSessionId の下で「新しい」行を始める:
      // drained の前任をまず released に進め、それから再インストールする。'released' の前任は
      // 前サイクルで進めたもの —— 拡張機能の経路は次回の再読み込みで決定的 ID をそれに解決するため、
      // 中断せず同様に新規で再インストールしなければならない（R16 の修正で生じた問題）。
      // initialize() が released の previous を無効化するのと全く同じ扱い。新しいアクティブ行は
      // 再読み込みが導出するオーナー ID を保つ。すべての行を released にしてアクティブを 1 つも残さないと、
      // 決定的なオーナーが取り残されてしまう。
      if (previous.releaseState === 'drained')
        await this.commitConfiguration({
          ...previous,
          releaseState: 'released',
        });
      // Past every existing row for this server so the fresh row supersedes them
      // all (a prior cycle may have left a higher-revision random row behind).
      // 日本語: このサーバーの既存行すべてより大きいリビジョンにし、新しい行がそれらすべてを
      // 置き換えるようにする（前サイクルがより高いリビジョンのランダム ID 行を残している可能性がある）。
      configRevision =
        this.configurations()
          .filter((entry) => entry.serverId === pin.serverId)
          .reduce((max, entry) => Math.max(max, entry.configRevision), 0) + 1;
      previous = undefined;
    }
    if (previous) {
      if (previous.releaseState !== 'active')
        throw new HostedMcpRecoveryRequiredError();
      configuration = previous;
    } else {
      const configurationId = operationId;
      configuration = {
        configurationId,
        runtimeSessionId: this.broker.runtimeSessionId,
        serverId: pin.serverId,
        serverRevision: pin.serverRevision,
        configRevision,
        catalogRevision: null,
        connectionGeneration: null,
        catalogRef: null,
        releaseState: 'active',
        run: this.run(configurationId, pin),
      };
      await this.commitConfiguration(configuration);
    }
    if (configuration.run.execution === 'intent') {
      signal?.throwIfAborted();
      await this.acquireOwner();
      signal?.throwIfAborted();
      const runtime = this.broker.runtime!;
      configuration = {
        ...configuration,
        run: {
          ...configuration.run,
          state: 'running',
          execution: 'dispatch_started',
          runtime: {
            runtimeBindingId: runtime.bindingId,
            generation: runtime.generation,
          },
        },
      };
      await this.commitConfiguration(configuration);
      // A committed dispatch must reach its original Runtime even if cancellation
      // raced the journal write; cancellation stops waiting, not that dispatch.
      // 日本語: コミット済みの送信は、キャンセルがジャーナル書き込みと競合したとしても元のランタイムに
      // 届かなければならない。キャンセルが止めるのは「待つこと」であって、その送信自体ではない。
      operation = await this.dispatch(
        {
          kind: 'mcp-configure',
          sessionKey: this.key,
          operationId: configuration.configurationId,
          serverId: pin.serverId,
          serverRevision: pin.serverRevision,
          definitionDigest: pin.definitionDigest,
          configRevision: configuration.configRevision,
          grant: this.grant('mcp_configuration', configuration.configurationId),
        },
        signal,
      );
    } else {
      if (configuration.catalogRef) {
        // lookup() reports every failure as an unknown outcome; acquiring
        // first keeps a retryable Broker refusal recognizable.
        // 日本語: lookup() はあらゆる失敗を「結果不明」として報告するため、先にオーナーを取得して
        // おくことで、再試行可能なブローカーの拒否を判別できるようにする。
        await this.acquireOwner(true);
        this.revalidating.add(configuration.configurationId);
      }
      operation = await waitForTurn(
        this.lookup(configuration.configurationId),
        signal,
      );
    }
    // 【補足】concluded: 永続記録上で既に終端状態（確定/失敗/キャンセル）か。終端なら状態を
    // 書き換えない（記録は前進のみ）。
    const concluded = ['settled', 'failed', 'cancelled'].includes(
      configuration.run.state,
    );
    if (operation.state !== 'settled') {
      if (
        !concluded &&
        !(
          configuration.run.execution === 'outcome_unknown' &&
          operation.state === 'running'
        )
      )
        await this.commitConfiguration({
          ...configuration,
          run: {
            ...configuration.run,
            state:
              operation.state === 'running' ? 'waiting' : 'recovery_blocked',
            execution:
              operation.state === 'running'
                ? 'dispatch_started'
                : 'outcome_unknown',
            reason: operation.state === 'running' ? null : 'outcome_unknown',
          },
        });
      throw new HostedMcpRecoveryRequiredError();
    }
    if (operation.error || !operation.catalog) {
      if (!concluded)
        await this.commitConfiguration({
          ...configuration,
          run: {
            ...configuration.run,
            state: 'failed',
            execution: 'settled',
            reason: null,
          },
        });
      if (operation.error?.code === 'managed_mcp_connection_quota')
        throw new HostedMcpConnectionQuotaError();
      throw new Error('Runtime MCP configuration failed.');
    }
    const catalog = operation.catalog;
    if (
      catalog.serverId !== pin.serverId ||
      catalog.serverRevision !== pin.serverRevision ||
      catalog.definitionDigest !== pin.definitionDigest ||
      catalog.configRevision !== configuration.configRevision
    )
      throw new HostedMcpRecoveryRequiredError();
    if (configuration.catalogRef) {
      const saved = JSON.parse(
        (await this.session.resources.read(configuration.catalogRef)).toString(
          'utf8',
        ),
      ) as unknown;
      if (digest(saved) !== digest(catalog))
        throw new HostedMcpRecoveryRequiredError();
    } else {
      const catalogRef = await this.publish('managed-mcp-catalog', catalog);
      configuration = {
        ...configuration,
        catalogRef,
        catalogRevision: catalog.catalogRevision,
        connectionGeneration: catalog.connectionGeneration,
        run: {
          ...configuration.run,
          state: 'settled',
          execution: 'settled',
          reason: null,
        },
      };
      await this.commitConfiguration(configuration);
    }
    if (
      (this.catalogs.get(pin.serverId)?.configuration.configRevision ?? 0) <=
      configuration.configRevision
    )
      this.catalogs.set(pin.serverId, { configuration, catalog });
    this.bindings.set(configuration.configurationId, {
      configuration,
      catalog,
    });
    // A non-terminal close drains EVERY row of the session, but only the latest
    // per server is reinstalled, so superseded siblings would linger 'drained'
    // and hold recoveryBlocked (and block mountHandback) forever (R16-1). Now
    // that the replacing active row under this owner is committed, advance the
    // remaining same-owner drained rows to released — they are already drained,
    // so no mcp-release dispatch is owed. Superseded rows under OTHER owners are
    // the discard-leak case, handled at cold load (releaseSupersededDrained).
    // 日本語: 非終端の close はセッションのすべての行をドレインするが、再インストールされるのは
    // サーバーごとに最新の行だけなので、置き換えられた兄弟行は 'drained' のまま残り、recoveryBlocked
    // を保持し続けて（mountHandback もブロックし）続けてしまう（R16-1）。このオーナーの下で置き換え後の
    // アクティブ行がコミットされた今、残っている同オーナーの drained 行を released に進める ——
    // 既にドレイン済みなので mcp-release の送信は不要。他のオーナーの下の置き換え済み行は破棄リークの
    // ケースで、コールドロード時（releaseSupersededDrained）に処理する。
    for (const entry of this.configurations()) {
      if (
        entry.serverId === pin.serverId &&
        entry.runtimeSessionId === this.broker.runtimeSessionId &&
        entry.releaseState === 'drained' &&
        entry.configurationId !== configuration.configurationId
      )
        await this.commitConfiguration({ ...entry, releaseState: 'released' });
    }
  }

  // 【補足】有効なサーバーのカタログ一覧（configuration-routes.ts の一覧 API などで使う）。
  getCatalogs(): readonly ManagedMcpCatalog[] {
    return [...this.catalogs.values()]
      .filter(({ catalog }) => this.enabled(catalog.serverId))
      .map(({ catalog }) => catalog);
  }

  // 【補足】未確定（settled/failed/cancelled 以外）の MCP 操作レコードが残っているか。
  hasPendingOperations(): boolean {
    return this.session.authority
      .extensionRecordsInDomain('mcp_operation')
      .some(
        (entry) =>
          !['settled', 'failed', 'cancelled'].includes(entry.run.state),
      );
  }

  // 【補足】未確定、または解放中の構成レコードがあるか。
  get hasUnsettledConfigurations(): boolean {
    return this.configurations().some(
      (entry) =>
        !['settled', 'failed', 'cancelled'].includes(entry.run.state) ||
        entry.releaseState === 'releasing',
    );
  }

  // 【補足】リカバリーが必要でブロックされているか。管理コマンド未確定・未確定操作あり・
  // 未確定/解放中の構成あり、または settings 無しで drained 行が残る場合に true。
  get recoveryBlocked(): boolean {
    return (
      (this.settings !== undefined &&
        this.managementStatus(this.settings).state !== 'settled') ||
      this.hasPendingOperations() ||
      this.configurations().some(
        (entry) =>
          !['settled', 'failed', 'cancelled'].includes(entry.run.state) ||
          entry.releaseState === 'releasing' ||
          (entry.releaseState === 'drained' && !this.settings),
      )
    );
  }

  // 【補足】モデルに公開する関数宣言（Tool Calling 用の FunctionDeclaration）を作る。
  // ツール名はサーバー ID・リビジョン・接続世代などから作ったハッシュ（toolName()）で、
  // 説明文に元の MCP サーバー名とツール名を埋め込む。ディスカバリーが complete/partial のカタログのみ対象。
  // 呼び出し元: hosted-workspace-tool-turn.ts。
  tools(): FunctionDeclaration[] {
    return [...this.catalogs.values()]
      .filter(({ catalog }) => this.enabled(catalog.serverId))
      .flatMap(({ catalog }) =>
        catalog.discovery.tools === 'complete' ||
        catalog.discovery.tools === 'partial'
          ? catalog.tools.map((tool) => ({
              name: this.toolName(catalog, tool.name),
              description: `MCP server: ${JSON.stringify(catalog.serverId)}\nMCP tool: ${JSON.stringify(tool.name)}${tool.description ? `\n${tool.description}` : ''}`,
              parametersJsonSchema: tool.inputSchema,
            }))
          : [],
      );
  }

  // 【補足】モデルが呼んだツール名（ハッシュ名）から、該当カタログと構成を逆引きし、
  // ブローカーへ送る 'mcp-invoke' 要求（MANAGED_MCP_TOOL 経由）を組み立てる。
  // 無効化されたサーバーや、settings/拡張機能モードで構成がアクティブでないものはスキップする。
  // 見つからなければ undefined（MCP ツールではない）。
  toolInput(
    name: string,
    args: Record<string, unknown>,
    operationId: string,
  ): { toolName: string; input: ManagedMcpInvoke } | undefined {
    for (const { catalog, configuration } of this.bindings.values()) {
      if (
        !this.enabled(catalog.serverId) ||
        ((this.settings || this.extensionServers !== undefined) &&
          parseMcpConfiguration(
            this.session.authority.extensionRecord(
              'mcp_configuration',
              configuration.configurationId,
            )!.record,
          ).releaseState !== 'active')
      )
        continue;
      const tool = catalog.tools.find(
        (candidate) => this.toolName(catalog, candidate.name) === name,
      );
      if (!tool) continue;
      return {
        toolName: MANAGED_MCP_TOOL,
        input: {
          kind: 'mcp-invoke',
          sessionKey: this.key,
          operationId,
          serverId: catalog.serverId,
          serverRevision: catalog.serverRevision,
          configRevision: catalog.configRevision,
          catalogRevision: catalog.catalogRevision,
          connectionGeneration: catalog.connectionGeneration,
          grant: this.grant('mcp_configuration', configuration.configurationId),
          request: { kind: 'tool_call', name: tool.name, arguments: args },
        },
      };
    }
    return undefined;
  }

  // 【補足】ツール呼び出し以外の MCP 要求（リソース読み出し等）を、操作レコードを永続化しつつ実行する。
  // 1. 既存の operationId なら引数ダイジェストとサーバーが一致するか確認（冪等な再実行）。
  //    新規なら refresh() 後に操作レコードを intent で作成。
  // 2. 結果が保存済み、または未開始が証明済みならローカルの結果を返す。
  // 3. intent ならオーナー取得後に再読み込みし、dispatch_started をコミットしてから送信。
  //    送信済みなら lookup() で問い合わせる。
  // 4. accept() で応答を永続記録に反映して返す。
  async invoke(
    operationId: string,
    serverId: string,
    request: ResourceRequest,
  ): Promise<ManagedMcpOperationView> {
    if (
      request.kind === 'resource_read'
        ? !request.uri.trim()
        : !request.name.trim()
    )
      throw new Error('MCP request requires a nonempty name or URI.');
    const old = this.session.authority.extensionRecord(
      'mcp_operation',
      operationId,
    );
    let record: McpOperation;
    let response: ManagedMcpOperationView;
    if (old) {
      record = parseMcpOperation(old.record);
      if (
        record.argsRef.digest !== digest(request) ||
        record.serverId !== serverId
      )
        throw new HostedMcpConflictError('MCP operation identity conflicts.');
    } else {
      await this.refresh();
      const installed = this.catalogs.get(serverId);
      if (!installed)
        throw new Error('MCP server is not bound to this Session.');
      const { catalog, configuration } = installed;
      const argsRef = await this.publish('managed-mcp-arguments', request);
      record = {
        operationId,
        configurationId: configuration.configurationId,
        serverId,
        serverRevision: catalog.serverRevision,
        configRevision: catalog.configRevision,
        connectionGeneration: catalog.connectionGeneration,
        catalogRevision: catalog.catalogRevision,
        operationKind: request.kind,
        argsRef,
        resultRef: null,
        cancelRequested: false,
        run: this.run(operationId, {
          serverId,
          serverRevision: configuration.serverRevision,
          definitionDigest: configuration.run.definition!.definitionDigest,
        }),
      };
      await this.commitOperation(record);
    }
    let saved = await this.localOperationView(record);
    if (saved) return saved;
    if (record.run.execution === 'intent') {
      await this.acquireOwner();
      record = parseMcpOperation(
        this.session.authority.extensionRecord('mcp_operation', operationId)!
          .record,
      );
      saved = await this.localOperationView(record);
      if (saved) return saved;
    }
    if (record.run.execution === 'intent') {
      record = {
        ...record,
        run: { ...record.run, state: 'running', execution: 'dispatch_started' },
      };
      await this.commitOperation(record);
      response = await this.dispatch({
        kind: 'mcp-invoke',
        sessionKey: this.key,
        operationId,
        serverId,
        serverRevision: record.serverRevision,
        configRevision: record.configRevision,
        connectionGeneration: record.connectionGeneration,
        catalogRevision: record.catalogRevision,
        grant: this.grant('mcp_operation', operationId),
        request,
      });
    } else response = await this.lookup(operationId);
    return this.accept(record, response);
  }

  // 【補足】リモートに問い合わせずに分かる操作結果を返す。保存済みの結果があればそれを、
  // 未開始が証明済み（not_started_proven）ならキャンセル扱いの結果を返す。どちらでもなければ undefined。
  private async localOperationView(
    record: McpOperation,
  ): Promise<ManagedMcpOperationView | undefined> {
    if (record.resultRef)
      return JSON.parse(
        (await this.session.resources.read(record.resultRef)).toString('utf8'),
      ) as ManagedMcpOperationView;
    if (record.run.execution === 'not_started_proven')
      return {
        operationId: record.operationId,
        state: 'settled',
        error: { code: 'managed_mcp_cancelled' },
      };
    return undefined;
  }

  // 【補足】操作の現在状態を返す。intent（まだ送信していない）なら running とみなす。
  async status(operationId: string): Promise<ManagedMcpOperationView> {
    const saved = this.session.authority.extensionRecord(
      'mcp_operation',
      operationId,
    );
    if (!saved) throw new Error('MCP operation was not found.');
    const record = parseMcpOperation(saved.record);
    const local = await this.localOperationView(record);
    if (local) return local;
    if (record.run.execution === 'intent')
      return { operationId, state: 'running' };
    return this.accept(record, await this.lookup(operationId));
  }

  // 【補足】ランタイムからの応答を操作レコードへ反映する。最新レコードを読み直し、
  // running ならそのまま返し、settled 以外（結果不明など）は recovery_blocked を記録、
  // settled なら応答をリソースとして保存し settled/failed で確定する。
  private async accept(
    record: McpOperation,
    response: ManagedMcpOperationView,
  ): Promise<ManagedMcpOperationView> {
    record = parseMcpOperation(
      this.session.authority.extensionRecord(
        'mcp_operation',
        record.operationId,
      )!.record,
    );
    const local = await this.localOperationView(record);
    if (local) return local;
    if (response.state === 'running') return response;
    if (response.state !== 'settled') {
      await this.commitOperation({
        ...record,
        run: {
          ...record.run,
          state: 'recovery_blocked',
          execution: 'outcome_unknown',
          reason: 'outcome_unknown',
        },
      });
      return response;
    }
    const resultRef = await this.publish('managed-mcp-response', response);
    await this.commitOperation({
      ...record,
      resultRef,
      run: {
        ...record.run,
        state: response.error ? 'failed' : 'settled',
        execution: 'settled',
        reason: null,
      },
    });
    return response;
  }

  // 【補足】操作のキャンセル。結果が確定済みならそれを返す。読み込み後にレコードが更新されていたら
  // 再帰的にやり直す（楽観的な再試行）。まだ送信前（intent）なら「未開始が証明済み」として
  // cancelled で確定。送信済みなら cancelRequested を記録し、'mcp-cancel' を送って応答を accept する。
  async cancel(operationId: string): Promise<ManagedMcpOperationView> {
    const saved = this.session.authority.extensionRecord(
      'mcp_operation',
      operationId,
    );
    if (!saved) throw new Error('MCP operation was not found.');
    const record = parseMcpOperation(saved.record);
    const local = await this.localOperationView(record);
    if (local) return local;
    if (
      this.session.authority.extensionRecord('mcp_operation', operationId)!
        .revision !== saved.revision
    )
      return this.cancel(operationId);
    if (record.run.execution === 'intent') {
      await this.commitOperation({
        ...record,
        cancelRequested: true,
        run: {
          ...record.run,
          state: 'cancelled',
          execution: 'not_started_proven',
          reason: null,
        },
      });
      return this.status(operationId);
    }
    await this.commitOperation({ ...record, cancelRequested: true });
    await this.acquireOwner();
    return this.accept(
      record,
      await this.broker.control({
        kind: 'mcp-cancel',
        sessionKey: this.key,
        operationId,
        targetOperationId: operationId,
      }),
    );
  }

  // 【補足】未確定の作業を照合してからリソースを閉じる。terminal=true はセッション削除時など
  // （lifecycle-routes.ts では DELETE メソッドのとき）。
  async close(opts: { terminal?: boolean } = {}): Promise<void> {
    await this.reconcileEffects();
    await this.closeResources(opts);
  }

  /**
   * The idle-suspension close: leaves settled connections and the mount to
   * the Broker's idle reclamation when it advertises parking, and drains
   * otherwise. The sealed journal head is what marks the owner parked.
   *
   * 日本語
   * アイドル時のサスペンド（一時停止）用の close。ブローカーがパーキング（parking）を提示している
   * 場合は、確定済みの接続とマウントをブローカーのアイドル回収に任せ、そうでなければドレインする。
   * オーナーがパーキング中であることを示すのは、封印されたジャーナルの先頭（sealed journal head）。
   * 【補足】呼び出し元: hosted-harness-session/session-suspension.ts。
   */
  async suspend(): Promise<void> {
    await this.reconcileEffects();
    if (!(await this.park())) await this.closeResources({ terminal: false });
  }

  /**
   * Whether a suspension now would park this owner rather than drain it. An
   * Action park reads it first, because a drained owner comes back under a
   * new connection generation and its tool names no longer match the saved
   * batch.
   *
   * 日本語
   * 今サスペンドしたら、このオーナーはドレインではなくパーキングされるか。Action のパーキングは
   * 先にこれを確認する。ドレインされたオーナーは新しい接続世代で復帰するため、ツール名
   * （接続世代を含むハッシュ）が保存済みのバッチと一致しなくなるから。
   */
  parkable(): boolean {
    return this.keptConfigurations() !== undefined && this.broker.mcpParkable;
  }

  // 【補足】パーキングで保持する構成（有効サーバーごとの最新構成）を返す。1 つも無い、または
  // どれかがアクティブ・確定済み・接続世代ありの条件を満たさなければ undefined（パーキング不可）。
  private keptConfigurations(
    configurations = this.configurations(),
  ): Map<string, McpConfiguration> | undefined {
    const kept = new Map<string, McpConfiguration>();
    for (const pin of this.selectedServers) {
      if (pin.state !== 'enabled') continue;
      const latest = configurations
        .filter(
          (entry) =>
            entry.serverId === pin.serverId &&
            !['failed', 'cancelled'].includes(entry.run.state),
        )
        .sort((a, b) => a.configRevision - b.configRevision)
        .at(-1);
      if (latest) kept.set(latest.configurationId, latest);
    }
    if (
      kept.size === 0 ||
      [...kept.values()].some(
        (entry) =>
          entry.releaseState !== 'active' ||
          entry.run.state !== 'settled' ||
          entry.connectionGeneration === null,
      )
    )
      return undefined;
    return kept;
  }

  private async park(): Promise<boolean> {
    const configurations = this.configurations();
    const kept = this.keptConfigurations(configurations);
    if (!kept) return false;
    // Not the reuse form: a recovery-blocked turn may have handed the mount
    // back, and a parked owner must hold it to be found and reclaimed.
    // 日本語: ここは再利用形式（acquireOwner(true)）ではない。リカバリーでブロックされたターンが
    // マウントを返却している可能性があり、パーキングされたオーナーは発見・回収されるために
    // マウントを保持していなければならないから。
    await this.acquireOwner();
    if (!this.broker.mcpParkable) return false;
    for (const entry of configurations)
      if (entry.releaseState !== 'released' && !kept.has(entry.configurationId))
        await this.retire(entry.configurationId);
    return true;
  }

  // 【補足】未確定の副作用を照合（reconcile）する。進行中の作業があれば即リカバリー要。
  // 1. 未確定の操作: 未送信（intent）ならキャンセル、送信済みなら status() で結果を取り込む。
  // 2. それでも未確定の操作が残ればリカバリー要。
  // 3. 未確定の構成: 送信済みなら install() で結果を取り込み（failed で確定した場合の例外は無視）、
  //    未送信なら「未開始が証明済み」として cancelled にする。
  async reconcileEffects(): Promise<void> {
    if (this.initializing || this.refreshing || this.configuring.size)
      throw new HostedMcpRecoveryRequiredError();
    for (const entry of this.session.authority.extensionRecordsInDomain(
      'mcp_operation',
    )) {
      if (['settled', 'failed', 'cancelled'].includes(entry.run.state))
        continue;
      const operation = parseMcpOperation(entry.record);
      if (operation.run.execution === 'intent')
        await this.cancel(operation.operationId);
      else await this.status(operation.operationId);
    }
    if (this.hasPendingOperations()) throw new HostedMcpRecoveryRequiredError();
    for (const configuration of this.configurations()) {
      if (['settled', 'failed', 'cancelled'].includes(configuration.run.state))
        continue;
      if (configuration.run.execution !== 'intent') {
        try {
          await this.install(
            {
              serverId: configuration.serverId,
              serverRevision: configuration.serverRevision,
              definitionDigest: configuration.run.definition!.definitionDigest,
            },
            configuration,
          );
        } catch (cause) {
          const current = this.session.authority.extensionRecord(
            'mcp_configuration',
            configuration.configurationId,
          )!;
          if (
            current.run.state !== 'failed' ||
            current.run.execution !== 'settled'
          )
            throw cause;
        }
        continue;
      }
      const cancelled: McpConfiguration = {
        ...configuration,
        run: {
          ...configuration.run,
          state: 'cancelled',
          execution: 'not_started_proven',
          reason: null,
        },
      };
      await this.commitConfiguration(cancelled);
    }
  }

  async closeResources(opts: { terminal?: boolean } = {}): Promise<void> {
    // The default is non-terminal (R14-1), for a v1 detach or an extension
    // discard, which a reload may follow; the branch below says why. A delete
    // and a lifecycle close pass terminal, and the RELEASED tombstone it
    // leaves meets no later acquire of this owner, or of a Hook owner sharing
    // its broker: the release runs in settle_resources, the last phase; a
    // reload of a closing Session carries its lifecycle authority, which sets
    // mcpClosing; and a retried close finds the rows released, while the
    // Broker answers a release of a released owner too.
    // 日本語: 既定は非終端（R14-1）で、v1 のデタッチや拡張機能の破棄（その後に再読み込みが続きうる）
    // 向け。理由は下の分岐を参照。削除とライフサイクルの close は terminal を渡し、それが残す
    // RELEASED の墓標は、このオーナー（またはそのブローカーを共有する Hook オーナー）の以後の取得と
    // 出会うことはない: 解放は最後のフェーズである settle_resources で実行され、終了中セッションの
    // 再読み込みはライフサイクル権限を持ち込んで mcpClosing を設定し、再試行された close は
    // 行が released であることを見つけ、ブローカーも解放済みオーナーの解放に応答するから。
    // 【補足】処理の流れ: 未確定があればリカバリー要 → 何も保持していなければ終了 →
    // 必要ならオーナー取得 → 構成をドレイン → 非終端ならマウント返却のみ / 終端ならブローカー解放と
    // 構成の released 化。
    const terminal = opts.terminal ?? false;
    if (
      this.hasPendingOperations() ||
      this.configurations().some(
        (entry) =>
          !['settled', 'failed', 'cancelled'].includes(entry.run.state),
      )
    )
      throw new HostedMcpRecoveryRequiredError();
    const configurations = this.configurations().filter(
      (entry) => entry.releaseState !== 'released',
    );
    const hookOwner = this.session.authority
      .extensionRecordsInDomain('hook_execution')
      .some(
        (entry) =>
          parseHookExecution(entry.record).runtimeSessionId ===
            this.broker.runtimeSessionId && entry.run.runtime !== null,
      );
    if (!this.acquired && !configurations.length && !hookOwner) return;
    if (
      configurations.some(
        (entry) =>
          entry.releaseState === 'releasing' &&
          entry.connectionGeneration !== null,
      ) &&
      configurations.every((entry) => entry.releaseState !== 'active')
    ) {
      await this.acquireOwner();
    }
    if (
      configurations.some(
        (entry) =>
          entry.releaseState === 'active' &&
          entry.run.execution !== 'not_started_proven' &&
          !(entry.run.state === 'failed' && entry.run.execution === 'settled'),
      )
    ) {
      await this.acquireOwner();
    }
    await this.drainConfigurations(configurations);
    if (!terminal) {
      // A detach hands the mount back but keeps the owner re-acquirable
      // (R14-1): a terminal release would persist a RELEASED tombstone under
      // the id the next load recomputes, wedging every later acquire. The
      // drained configurations stay short of `released` on purpose — the
      // reload derives this owner's id from the configurations that are not
      // `released`, so marking them released would recompute a different id
      // and strand the deterministic owner. The handback sweeps nothing, so
      // live or unproven work refuses it; name that as recovery-required the
      // way the pending-operation check above does (R14-2).
      // 日本語: デタッチはマウントを返却するが、オーナーは再取得可能なまま残す（R14-1）。終端の解放を
      // すると、次回の読み込みが再計算する ID の下に RELEASED の墓標が永続化され、以後の取得がすべて
      // 詰まってしまう。ドレインされた構成は意図的に `released` の手前に留める —— 再読み込みは
      // `released` でない構成からこのオーナーの ID を導出するので、released にすると別の ID が
      // 計算され、決定的なオーナーが取り残される。返却処理は何も掃除しないため、実行中または未証明の
      // 作業があれば返却は拒否される。その場合は上の保留操作チェックと同様にリカバリー要として扱う（R14-2）。
      const claim = this.broker.mountClaim();
      if (claim !== undefined) {
        try {
          await this.broker.releaseMount(claim);
        } catch (cause) {
          if (!fencedMountHandback(cause)) throw cause;
          throw new HostedMcpRecoveryRequiredError();
        }
      }
      this.acquired = false;
      this.ownerReady = false;
      return;
    }
    await this.broker.release();
    await this.markReleased(configurations);
  }

  // 【補足】構成ごとに接続を解放して 'drained' にする。
  // - 失敗確定・未開始証明済みの構成はランタイム上に接続が無いので、状態だけ releasing → drained に進める。
  // - それ以外は確定済みかつ接続世代が必要。'<構成ID>:release' という決定的な操作 ID で
  //   'mcp-release' を送信（既に releasing なら lookup() で結果確認し、不明なら再送）する。
  private async drainConfigurations(
    configurations: readonly McpConfiguration[],
  ): Promise<void> {
    for (let configuration of configurations) {
      if (configuration.releaseState === 'drained') continue;
      if (
        (configuration.run.state === 'failed' &&
          configuration.run.execution === 'settled') ||
        configuration.run.execution === 'not_started_proven'
      ) {
        if (configuration.releaseState === 'active')
          await this.commitConfiguration({
            ...configuration,
            releaseState: 'releasing',
          });
        await this.commitConfiguration({
          ...configuration,
          releaseState: 'drained',
        });
        continue;
      }
      if (
        configuration.connectionGeneration === null ||
        configuration.run.state !== 'settled'
      )
        throw new HostedMcpRecoveryRequiredError();
      const operationId = `${configuration.configurationId}:release`;
      let response: ManagedMcpOperationView | undefined;
      if (configuration.releaseState === 'releasing') {
        response = await this.lookup(operationId);
      } else {
        configuration = { ...configuration, releaseState: 'releasing' };
        await this.commitConfiguration(configuration);
      }
      if (!response || response.state === 'outcome_unknown') {
        await this.acquireOwner(true);
        response = await this.dispatch({
          kind: 'mcp-release',
          sessionKey: this.key,
          operationId,
          serverId: configuration.serverId,
          serverRevision: configuration.serverRevision,
          connectionGeneration: configuration.connectionGeneration!,
          grant: this.grant('mcp_configuration', configuration.configurationId),
        });
      }
      if (response.state !== 'settled' || response.error)
        throw new HostedMcpRecoveryRequiredError();
      await this.commitConfiguration({
        ...configuration,
        releaseState: 'drained',
      });
    }
  }

  // 【補足】管理コマンド（settings.command）を適用する。対象サーバーの他の構成をドレインし、
  // 無効化なら終了、有効化ならコマンドの operationId で configure() する。
  async manage(settings: HostedMcpSettings): Promise<void> {
    if (this.hasPendingOperations()) throw new HostedMcpRecoveryRequiredError();
    this.settings = settings;
    this.ready = undefined;
    const { command } = settings;
    this.catalogs.delete(command.serverId);
    await this.drainConfigurations(
      this.configurations().filter(
        (entry) =>
          entry.serverId === command.serverId &&
          entry.configurationId !== command.operationId &&
          entry.releaseState !== 'released',
      ),
    );
    if (
      settings.servers.find((pin) => pin.serverId === command.serverId)
        ?.state !== 'enabled'
    )
      return;
    const pin = settings.servers.find(
      (entry) =>
        entry.serverId === command.serverId && entry.state === 'enabled',
    );
    if (!pin) throw new HostedMcpConflictError('MCP server is not enabled.');
    const saved = this.configurations().find(
      (entry) => entry.configurationId === command.operationId,
    );
    const revision = saved
      ? saved.configRevision - 1
      : Math.max(
          0,
          ...this.configurations()
            .filter((entry) => entry.serverId === command.serverId)
            .map((entry) => entry.configRevision),
        );
    await this.configure(command.operationId, pin, revision);
  }

  private async markReleased(
    configurations: readonly McpConfiguration[],
  ): Promise<void> {
    for (const configuration of configurations)
      await this.commitConfiguration({
        ...configuration,
        releaseState: 'released',
      });
    this.acquired = false;
    this.ownerReady = false;
  }

  // 【補足】ジャーナルの 'mcp_configuration' ドメインの全レコードをパースして返す
  // （毎回ジャーナルから読み直すので常に最新の永続状態を反映する）。
  private configurations(): McpConfiguration[] {
    return this.session.authority
      .extensionRecordsInDomain('mcp_configuration')
      .map((entry) => parseMcpConfiguration(entry.record));
  }

  // 【補足】ブローカー上でこのセッションのオーナー（ワークスペースのマウント）を取得する。
  // - reuse=true かつ ownerReady なら何もしない。
  // - ライフサイクル権限がある場合（終了処理中など）は、構成・Hook レコードに記録されたランタイム
  //   バインディングがすべて同一であることを確認し、そのランタイムを指定して取得する。
  // - ブローカーが拒否した場合は acquired を元に戻す。
  // - 取得後、記録済みのランタイムと実際のランタイムが食い違えばリカバリー要。
  // - 初回のみ構成レコードを再コミットして操作グラントのオーナーを更新する。
  async acquireOwner(reuse = false): Promise<void> {
    if (reuse && this.ownerReady) return;
    const previouslyAcquired = this.acquired;
    this.acquired = true;
    try {
      if (this.options.lifecycleAuthority?.()) {
        const pins = [
          ...this.configurations()
            .filter(
              (entry) =>
                entry.runtimeSessionId === this.broker.runtimeSessionId,
            )
            .flatMap((entry) => (entry.run.runtime ? [entry.run.runtime] : [])),
          ...this.session.authority
            .extensionRecordsInDomain('hook_execution')
            .filter(
              (entry) =>
                parseHookExecution(entry.record).runtimeSessionId ===
                this.broker.runtimeSessionId,
            )
            .flatMap((entry) => (entry.run.runtime ? [entry.run.runtime] : [])),
        ];
        const expected = pins[0];
        if (
          !expected ||
          pins.some(
            (pin) =>
              pin.runtimeBindingId !== expected.runtimeBindingId ||
              pin.generation !== expected.generation,
          )
        )
          throw new HostedMcpRecoveryRequiredError();
        await this.broker.acquire(expected);
      } else {
        await this.broker.acquire();
      }
    } catch (cause) {
      if (cause instanceof HostedWorkspaceBrokerRejection)
        this.acquired = previouslyAcquired;
      throw cause;
    }
    const runtime = this.broker.runtime;
    if (
      !runtime ||
      this.configurations().some(
        (entry) =>
          entry.runtimeSessionId === this.broker.runtimeSessionId &&
          entry.run.runtime !== null &&
          (entry.run.runtime.runtimeBindingId !== runtime.bindingId ||
            entry.run.runtime.generation !== runtime.generation),
      )
    )
      throw new HostedMcpRecoveryRequiredError();
    if (!this.grantsRenewed) {
      // A restored writer needs a higher durable revision to replace the old grant owner.
      // 日本語: 復元されたライターが古いグラントのオーナーを置き換えるには、より高い永続リビジョンが必要。
      for (const configuration of this.configurations()) {
        if (
          configuration.catalogRef &&
          configuration.releaseState !== 'released'
        )
          await this.commitConfiguration(configuration, true);
      }
      this.grantsRenewed = true;
    }
    this.ownerReady = true;
  }

  private get key() {
    return this.session.authority.sessionHeader.sessionKey;
  }

  // 【補足】モデル向けのツール名。サーバー ID・リビジョン・カタログリビジョン・接続世代・元のツール名の
  // ハッシュ先頭 32 文字に 'mcp_' を付ける。接続世代が変わると名前も変わるため、古い名前での呼び出しは
  // 一致せず弾かれる。
  private toolName(catalog: ManagedMcpCatalog, name: string): string {
    return `mcp_${digest([catalog.serverId, catalog.serverRevision, catalog.catalogRevision, catalog.connectionGeneration, name]).slice(0, 32)}`;
  }

  // 【補足】新しい構成/操作レコード用の初期実行状態（state='admitted', execution='intent'）を作る。
  private run(effectId: string, pin: HostedMcpServerPin): ExtensionRun {
    const runtime = this.broker.runtime;
    return {
      state: 'admitted',
      reason: null,
      definition: {
        definitionId: pin.serverId,
        definitionRevision: pin.serverRevision,
        definitionDigest: pin.definitionDigest,
      },
      effectId,
      executionCallId: null,
      dispatchId: null,
      deliveryId: null,
      delivery: null,
      execution: 'intent',
      runtime: runtime
        ? {
            runtimeBindingId: runtime.bindingId,
            generation: runtime.generation,
          }
        : null,
    };
  }

  // 【補足】ランタイムに渡す操作グラント（権限トークン）を発行する。レコード ID・現在のワーカー ID・
  // ワークスペース世代に紐づき、構成なら configure/discover/invoke/release、操作なら invoke のみを
  // 許可する。リース期間は 5 分（300_000 ms。数値リテラル中の _ は桁区切り）。
  private grant(
    domain: 'mcp_configuration' | 'mcp_operation',
    recordId: string,
  ) {
    return this.session.authority.issueOperationGrant({
      domain,
      recordId,
      ownerId: this.session.authority.currentActivation!.workerId,
      workspaceGeneration: this.broker.runtime!.workspaceGeneration,
      phases:
        domain === 'mcp_configuration'
          ? ['configure', 'discover', 'invoke', 'release']
          : ['invoke'],
      leaseDurationMs: 300_000,
    });
  }

  // 【補足】値を JSON として永続リソースに保存し、参照（DurableRef）を返す。
  private publish(kind: string, value: unknown) {
    return this.session.resources.publish(
      kind,
      Buffer.from(JSON.stringify(value)),
    );
  }

  private commitConfiguration(record: McpConfiguration, renew = false) {
    return this.commit(
      'mcp_configuration',
      record.configurationId,
      record,
      renew,
    );
  }
  private commitOperation(record: McpOperation) {
    return this.commit('mcp_operation', record.operationId, record);
  }

  // 【補足】拡張レコードをジャーナルへコミットする。内容が前回と同じなら書き込まない（renew 指定時を除く）。
  // commandId を新規なら ID、更新なら '<ID>:<次のリビジョン>' にすることで、同じ書き込みの重複を防ぐ（冪等性）。
  private async commit(
    domain: 'mcp_configuration' | 'mcp_operation',
    id: string,
    record: unknown,
    renew = false,
  ): Promise<void> {
    const previous = this.session.authority.extensionRecord(domain, id);
    if (!renew && previous && digest(previous.record) === digest(record))
      return;
    await this.session.authority.commitExtensionRecord(
      {
        operation: 'commitMcpRecord',
        commandId: previous ? `${id}:${previous.revision + 1}` : id,
        sessionKey: this.key,
        contentDigest: digest(record),
      },
      { domain, record },
      { class: 'trusted_entry' },
    );
  }

  // 【補足】ランタイムに 'mcp-status' を送って操作の状態を問い合わせる。失敗したらオーナーを
  // 取り直して 1 回だけ再試行し、それでも失敗したら例外ではなく 'outcome_unknown' を返す。
  private async lookup(operationId: string): Promise<ManagedMcpOperationView> {
    const operation: ManagedMcpControl = {
      kind: 'mcp-status',
      sessionKey: this.key,
      operationId,
      targetOperationId: operationId,
    };
    try {
      await this.acquireOwner(true);
      try {
        return await this.broker.control(operation);
      } catch {
        this.ownerReady = false;
        await this.acquireOwner();
        return await this.broker.control(operation);
      }
    } catch {
      return { operationId, state: 'outcome_unknown' };
    }
  }

  // 【補足】制御メッセージを送信し、完了までポーリングする。
  // 送信が例外になったら lookup() で状態を確認（送信自体は届いている可能性があるため）。
  // running の間は 100ms から倍々に最大 1 秒間隔で、最長 630 秒まで lookup() を繰り返す
  // （指数バックオフ（exponential backoff））。中断シグナルで待機を打ち切れる。
  private async dispatch(
    operation: ManagedMcpControl,
    signal?: AbortSignal,
  ): Promise<ManagedMcpOperationView> {
    let response: ManagedMcpOperationView;
    try {
      response = await waitForTurn(this.broker.control(operation), signal);
    } catch {
      signal?.throwIfAborted();
      response = await waitForTurn(this.lookup(operation.operationId), signal);
    }
    signal?.throwIfAborted();
    const deadline = Date.now() + 630_000;
    let interval = 100;
    while (response.state === 'running' && Date.now() < deadline) {
      await delay(interval, undefined, { signal });
      interval = Math.min(interval * 2, 1_000);
      response = await waitForTurn(this.lookup(operation.operationId), signal);
      signal?.throwIfAborted();
    }
    return response;
  }
}
