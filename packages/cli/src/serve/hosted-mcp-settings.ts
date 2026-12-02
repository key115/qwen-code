/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted セッションで「どの MCP サーバーを有効/無効/削除にするか」という
// MCP 選択設定（HostedMcpSettings）を、操作コマンド（add/edit/remove/enable/disable/reload/restart）
// 単位でセッションのジャーナル（domain record 'config_install'）に版（revision）付きで永続化する。
// - selectedMcpServers(): 直前の選択状態＋コマンドから次の選択状態を純粋関数として計算する
// - readHostedMcpSettings()/validateHostedMcpHistory(): 永続化済みの履歴を読み出し、再計算して整合性を検証する
// - HostedMcpManager: HTTP ルートから呼ばれ、コマンドの冪等再送（replay）・競合検出・コミット・
//   HostedMcpSession（hosted-mcp-session.ts）への実適用までをまとめて行う
// 主な呼び出し元: hosted-harness-session/configuration-routes.ts（MCP 管理ルート）、
// hosted-harness-session/session-open.ts（セッション再オープン時の履歴検証）。
import { createHash } from 'node:crypto';
import { MAX_MCP_SELECTION_ENTRIES } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  parseHostedMcpServers,
  type HostedMcpServerPin,
} from './hosted-mcp-definitions.js';
import {
  HostedMcpSession,
  HostedMcpConflictError,
  HostedMcpRecoveryRequiredError,
} from './hosted-mcp-session.js';
import {
  HostedWorkspaceBroker,
  type HostedWorkspaceBrokerOptions,
} from './hosted-workspace-broker.js';

// 【補足】MCP 管理コマンドの種類。TypeScript の文字列リテラルのユニオン型で、
// Java の enum に近いが実行時は単なる文字列として扱われる。
export type HostedMcpAction =
  | 'add'
  | 'edit'
  | 'remove'
  | 'enable'
  | 'disable'
  | 'reload'
  | 'restart';
// 【補足】1 サーバー分の選択状態。HostedMcpServerPin（サーバー ID・定義リビジョン・定義ダイジェスト）に
// state を加えたもの。'removed' も記録として残す（履歴の再計算と容量制限の計算に使うため）。
export interface HostedMcpSelection extends HostedMcpServerPin {
  readonly state: 'enabled' | 'disabled' | 'removed';
}
// 【補足】クライアントから送られる 1 回分の MCP 管理コマンド。
// operationId は冪等キー（UUID）、actorKey は操作者を表す 64 桁 16 進（SHA-256 想定）、
// expectedRevision は楽観的排他制御（optimistic concurrency）用の「現在の版」。
export interface HostedMcpCommand {
  readonly operationId: string;
  readonly actorKey: string;
  readonly action: HostedMcpAction;
  readonly serverId: string;
  readonly expectedRevision: number;
  readonly server?: HostedMcpServerPin;
}
// 【補足】永続化された設定の 1 版。revision は 1 から単調増加、sequence はジャーナル上の
// コミット位置（イベント列の通番）、servers はそのコマンド適用後の選択状態全体。
export interface HostedMcpSettings {
  readonly revision: number;
  readonly sequence: number;
  readonly servers: readonly HostedMcpSelection[];
  readonly command: HostedMcpCommand;
}
// 【補足】クライアントに返すコマンドの進行状況。'recovery_required' は自動では完了できず
// 復旧操作が必要な状態を表す。
export interface HostedMcpCommandStatus {
  readonly operationId: string;
  readonly action: HostedMcpAction;
  readonly serverId: string;
  readonly revision: number;
  readonly state: 'pending' | 'settled' | 'failed' | 'recovery_required';
  readonly error?: { readonly code: string };
}

// 【補足】直前の選択状態 previous にコマンド command を適用した「次の選択状態」を返す純粋関数。
// 処理の流れ:
// 1. add は「未登録（または removed）」のときだけ、それ以外は「登録済み」のときだけ許可する
// 2. add/edit はサーバー定義が必須で、定義リビジョンの巻き戻し（古い定義での上書き）を拒否する。
//    edit は disabled 状態を維持し、それ以外は enabled にする
// 3. remove/enable/disable/reload/restart は既存エントリの state だけを書き換える
//    （reload/restart は state を enabled のまま維持し、実際の再読込はセッション側が行う）
// 4. 全エントリ数・未削除数(32)・有効数(16) の上限を超えたら競合エラーにする
// validateHostedMcpHistory() からも同じ関数で再計算するため、副作用を持たせてはならない。
export function selectedMcpServers(
  previous: readonly HostedMcpSelection[],
  command: HostedMcpCommand,
): readonly HostedMcpSelection[] {
  // 【補足】Map は挿入順を保持するので、既存の並び順を保ったまま上書きできる。
  const selected = new Map(previous.map((pin) => [pin.serverId, pin]));
  const current = selected.get(command.serverId);
  const present = current && current.state !== 'removed';
  // 【補足】(add である) と (既に存在する) が一致する ＝ 「存在するのに add」または「存在しないのに add 以外」で競合。
  if ((command.action === 'add') === Boolean(present))
    throw new HostedMcpConflictError('MCP server selection conflicts.');
  if (command.action === 'add' || command.action === 'edit') {
    if (
      !command.server ||
      (current && command.server.serverRevision < current.serverRevision)
    )
      throw new HostedMcpConflictError('MCP definition revision conflicts.');
    selected.set(command.serverId, {
      ...command.server,
      state:
        command.action === 'edit' && current?.state === 'disabled'
          ? 'disabled'
          : 'enabled',
    });
  } else {
    if (
      !current ||
      current.state === 'removed' ||
      (command.action === 'enable'
        ? current.state !== 'disabled'
        : current.state !== 'enabled' && command.action !== 'remove')
    )
      throw new HostedMcpConflictError('MCP server state conflicts.');
    selected.set(command.serverId, {
      ...current,
      state:
        command.action === 'remove'
          ? 'removed'
          : command.action === 'disable'
            ? 'disabled'
            : 'enabled',
    });
  }
  const servers = [...selected.values()];
  if (
    servers.length > MAX_MCP_SELECTION_ENTRIES ||
    servers.filter((pin) => pin.state !== 'removed').length > 32 ||
    servers.filter((pin) => pin.state === 'enabled').length > 16
  )
    throw new HostedMcpConflictError('MCP selection exceeds its capacity.');
  return servers;
}

// 【補足】入場時（admission）の MCP サーバー一覧を初期状態（すべて enabled）とし、
// 履歴の各コマンドを selectedMcpServers() で順に再適用した結果が、保存済みの servers と
// 完全一致するかを検証する。改ざんや不整合な履歴があれば例外を投げる。
// hosted-harness-session/session-open.ts のセッションオープン時と HostedMcpManager.open() から呼ばれる。
export function validateHostedMcpHistory(
  admission: readonly HostedMcpServerPin[],
  history: readonly HostedMcpSettings[],
): void {
  let previous: readonly HostedMcpSelection[] = admission.map((pin) => ({
    ...pin,
    state: 'enabled',
  }));
  for (const settings of history) {
    if (
      JSON.stringify(selectedMcpServers(previous, settings.command)) !==
      JSON.stringify(settings.servers)
    )
      throw new Error('MCP settings history conflicts.');
    previous = settings.servers;
  }
}

// 【補足】値がプレーンなオブジェクト（null・配列でない）であることを確認するだけの小さな型ガード的ヘルパー。
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid MCP settings.');
  return value as Record<string, unknown>;
}

// 【補足】HTTP リクエストボディ（unknown）を HostedMcpCommand に厳格に変換する。
// 余分なキーや欠けたキーを許さず、operationId は UUID、actorKey は 64 桁 16 進、
// serverId は安全な文字種のみ、expectedRevision は 0 以上の安全な整数であることを検証する。
// add/edit の場合のみ server（定義のピン）が必須で、その serverId がコマンドと一致することも確認する。
// 呼び出し元: hosted-harness-session/configuration-routes.ts の MCP 管理ルート、および readHostedMcpSettings()。
export function parseHostedMcpCommand(value: unknown): HostedMcpCommand {
  const command = object(value);
  const action = command['action'];
  const needsServer = action === 'add' || action === 'edit';
  const keys = [
    'operationId',
    'actorKey',
    'action',
    'serverId',
    'expectedRevision',
    ...(needsServer ? ['server'] : []),
  ];
  if (
    Object.keys(command).length !== keys.length ||
    Object.keys(command).some((key) => !keys.includes(key)) ||
    typeof command['operationId'] !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      command['operationId'],
    ) ||
    typeof command['actorKey'] !== 'string' ||
    !/^[0-9a-f]{64}$/u.test(command['actorKey']) ||
    ![
      'add',
      'edit',
      'remove',
      'enable',
      'disable',
      'reload',
      'restart',
    ].includes(String(action)) ||
    typeof command['serverId'] !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(command['serverId']) ||
    !Number.isSafeInteger(command['expectedRevision']) ||
    Number(command['expectedRevision']) < 0 ||
    Number(command['expectedRevision']) >= Number.MAX_SAFE_INTEGER
  )
    throw new Error('Invalid MCP command.');
  const pin = needsServer
    ? parseHostedMcpServers([command['server']])[0]
    : undefined;
  if (pin && pin.serverId !== command['serverId'])
    throw new Error('MCP command server identity conflicts.');
  // 【補足】`...(pin ? { server: pin } : {})` は条件付きでプロパティを追加する TypeScript/JS の定番イディオム。
  // optional プロパティを undefined で埋めずに「キー自体を持たない」形にするため、
  // JSON.stringify による比較（submit() の replay 判定など）が安定する。
  return {
    operationId: command['operationId'],
    actorKey: command['actorKey'],
    action: action as HostedMcpAction,
    serverId: command['serverId'],
    expectedRevision: Number(command['expectedRevision']),
    ...(pin ? { server: pin } : {}),
  };
}

// 【補足】セッションのジャーナルから MCP 設定の履歴を読み出し、古い順の配列で返す。
// 最新レコード（domainRecord('config_install')）から previousRecordRef を辿って
// 連結リストのように過去へ遡り、最後に reverse() で時系列順に並べ直す。
// 各レコードについて以下を検証する（どれか 1 つでも違えば例外）:
// - 参照の種類・スキーマ版が正しく、同じレコードを二度辿っていない（循環防止）
// - 本文のキー集合・kind・revision（1 つずつ減っていくこと）・容量上限
// - コマンドの operationId/expectedRevision がレコードと一致すること
// - 対応する 'domain.committed' イベント（コミット位置 sequence）が存在すること
// - 先頭（previousRecordRef === null）が revision 1 であること
export async function readHostedMcpSettings(
  session: ManagedSession,
): Promise<readonly HostedMcpSettings[]> {
  const latest = session.authority.domainRecord('config_install');
  if (!latest) return [];
  let ref: typeof latest.recordRef | undefined = latest.recordRef;
  let revision = latest.revision;
  const history: HostedMcpSettings[] = [];
  const seen = new Set<string>();
  // 【補足】resourceId → コミットイベントの通番（sequence）の対応表を先に作っておく。
  const sequences = new Map(
    session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .filter(
        (event) =>
          event.kind === 'domain.committed' &&
          event.payload['domain'] === 'config_install',
      )
      .map((event) => [
        (event.payload['recordRef'] as { resourceId: string }).resourceId,
        event.sequence,
      ]),
  );
  // 【補足】ref が undefined になる（先頭レコードに到達する）まで過去へ遡るループ。
  while (ref) {
    if (
      ref.kind !== 'managed-config_install' ||
      ref.schemaVersion !== 1 ||
      seen.has(ref.resourceId)
    )
      throw new Error('Invalid MCP settings history.');
    seen.add(ref.resourceId);
    // 【補足】レコード本文はリソースストアに JSON（バイト列）として保存されているので読み出してパースする。
    const body = object(
      JSON.parse((await session.resources.read(ref)).toString('utf8')),
    );
    if (
      Object.keys(body).sort().join(',') !==
        'command,kind,operationId,previousRecordRef,revision,schemaVersion,servers' ||
      body['kind'] !== 'hosted-mcp-settings' ||
      body['schemaVersion'] !== 1 ||
      body['revision'] !== revision ||
      !Array.isArray(body['servers']) ||
      body['servers'].length > MAX_MCP_SELECTION_ENTRIES ||
      body['servers'].filter((value) => object(value)['state'] !== 'removed')
        .length > 32
    )
      throw new Error('Invalid MCP settings.');
    const command = parseHostedMcpCommand(body['command']);
    if (
      command.operationId !== body['operationId'] ||
      command.expectedRevision + 1 !== revision
    )
      throw new Error('MCP settings command revision conflicts.');
    const ids = new Set<string>();
    const servers = body['servers'].map(
      (value: unknown): HostedMcpSelection => {
        const { state, ...pin } = object(value);
        const [parsed] = parseHostedMcpServers([pin]);
        if (
          !['enabled', 'disabled', 'removed'].includes(String(state)) ||
          ids.has(parsed.serverId)
        )
          throw new Error('Invalid MCP selection.');
        ids.add(parsed.serverId);
        return { ...parsed, state: state as HostedMcpSelection['state'] };
      },
    );
    const sequence = sequences.get(ref.resourceId);
    if (sequence === undefined)
      throw new Error('MCP settings intent is missing.');
    history.push({ revision, sequence, command, servers });
    if (body['previousRecordRef'] === null) {
      if (revision !== 1) throw new Error('Missing MCP settings predecessor.');
      ref = undefined;
    } else {
      ref = assertManagedSessionDurableRef(
        body['previousRecordRef'] as ManagedSessionJsonValue,
        'MCP settings predecessor',
      );
      revision--;
    }
  }
  return history.reverse();
}

// 【補足】新しい MCP 設定の版をジャーナルにコミットする（トランザクション的な書き込み）。
// commandId に operationId を使い、contentDigest にコマンドの SHA-256 を入れることで、
// 同じ operationId の二重コミットや内容のすり替えをジャーナル側で検出できるようにしている。
// コミット後の revision が expectedRevision + 1 でなければ、他の書き込みと競合したとみなして例外にする。
export async function commitHostedMcpSettings(
  session: ManagedSession,
  command: HostedMcpCommand,
  servers: readonly HostedMcpSelection[],
): Promise<HostedMcpSettings> {
  const content = {
    kind: 'hosted-mcp-settings',
    schemaVersion: 1,
    servers,
    command,
  };
  const receipt = await session.authority.commitDomainRecord(
    {
      operation: 'manageMcp',
      commandId: command.operationId,
      sessionKey: session.authority.sessionHeader.sessionKey,
      contentDigest: createHash('sha256')
        .update(JSON.stringify(command))
        .digest('hex'),
    },
    { domain: 'config_install', content },
    { class: 'trusted_entry' },
  );
  if (receipt.revision !== command.expectedRevision + 1)
    throw new Error('MCP settings revision conflicts.');
  return {
    revision: receipt.revision,
    sequence: receipt.receipt.firstSequence,
    servers,
    command,
  };
}

// 【補足】1 つの Hosted セッションにおける MCP 管理の窓口。
// 1. open(): 永続化済み履歴を読み込み検証する
// 2. snapshot(): 現在の選択状態・利用可能なサーバー一覧・直近コマンドの状態を返す（GET 用）
// 3. submit(): コマンドを受け付け、検証 → コミット → HostedMcpSession.manage() で実適用する
// hosted-harness-session/configuration-routes.ts でリクエストごとに生成される。
// mcp（HostedMcpSession）は既存のものが渡されるか、submit() 時に遅延生成される。
export class HostedMcpManager {
  private history: readonly HostedMcpSettings[] = [];

  constructor(
    private readonly session: ManagedSession,
    private readonly admission: readonly HostedMcpServerPin[],
    private readonly options: HostedWorkspaceBrokerOptions,
    public mcp?: HostedMcpSession,
    private readonly hookBroker?: () => HostedWorkspaceBroker | undefined,
  ) {}

  // 【補足】利用可能な MCP 定義一覧を問い合わせるためのワークスペースブローカーを選ぶ。
  // 既存の MCP セッションやフック用ブローカーがあればそれを再利用し、なければ在庫照会専用に新規作成する。
  // originalOwner は、そのブローカーのランタイムセッションが過去に MCP 構成やフック実行を
  // 実際に行った（run.runtime が記録されている）「元の持ち主」かどうか。mcpDefinitions() に渡される。
  private inventoryBroker(): {
    broker: HostedWorkspaceBroker;
    originalOwner: boolean;
  } {
    const configurations =
      this.session.authority.extensionRecordsInDomain('mcp_configuration');
    const hooks =
      this.session.authority.extensionRecordsInDomain('hook_execution');
    const broker =
      this.mcp?.broker ??
      this.hookBroker?.() ??
      new HostedWorkspaceBroker(
        this.options,
        this.session.authority.sessionHeader.sessionKey,
        'mcp-management-inventory',
      );
    const originalOwner = [...configurations, ...hooks].some(
      (entry) =>
        object(entry.record)['runtimeSessionId'] === broker.runtimeSessionId &&
        entry.run.runtime !== null,
    );
    return { broker, originalOwner };
  }

  // 【補足】書き込み途中の追記（pending append）を確定させてから履歴を読むことで、
  // 直前のコミットが読み漏れないようにしている。
  async open(): Promise<void> {
    await this.session.authority.settlePendingAppend();
    this.history = await readHostedMcpSettings(this.session);
    validateHostedMcpHistory(this.admission, this.history);
  }

  // 【補足】operationId に対応するコマンドの状態を返す。MCP セッションが未生成なら
  // 実適用前とみなし 'pending' を返す。
  status(operationId: string): HostedMcpCommandStatus | undefined {
    const settings = this.history.find(
      (entry) => entry.command.operationId === operationId,
    );
    if (!settings) return undefined;
    return (
      this.mcp?.managementStatus(settings) ?? {
        operationId,
        action: settings.command.action,
        serverId: settings.command.serverId,
        revision: settings.revision,
        state: 'pending',
      }
    );
  }

  // 【補足】デフォルト引数に `this.history.at(-1)?.command.operationId` のような式を書けるのは
  // TypeScript/JS の特徴（呼び出し時に評価される）。inventory=false なら利用可能サーバー一覧の
  // 問い合わせ（ブローカー経由の外部呼び出し）を省略する。
  async snapshot(
    inventory = true,
    operationId = this.history.at(-1)?.command.operationId,
  ) {
    const settings = this.history.at(-1);
    const { broker, originalOwner } = this.inventoryBroker();
    return {
      sessionId: this.session.authority.sessionHeader.sessionKey.sessionId,
      revision: settings?.revision ?? 0,
      supported: true,
      availableServers: inventory
        ? await broker.mcpDefinitions(originalOwner)
        : [],
      servers:
        settings?.servers ??
        this.admission.map((pin) => ({ ...pin, state: 'enabled' as const })),
      ...(operationId ? { operation: this.status(operationId)! } : {}),
    };
  }

  // 【補足】コマンド受付の本体。処理の流れ:
  // 1. 同じ operationId が履歴にあれば再送（replay）とみなす。内容が異なれば競合、
  //    完了済みなら何もしない、最新でない未完了コマンドなら復旧が必要としてエラー、
  //    最新なら実適用を再試行する（冪等性の確保）
  // 2. 新規コマンドなら expectedRevision と現在の版を照合（楽観的排他制御）
  // 3. 前のコマンドが未完了・MCP 操作が実行中・構成が未確定などの場合は受け付けない
  // 4. selectedMcpServers() で次の状態を計算し、有効化/編集するサーバー定義が
  //    このワークスペースで公開されているか（リビジョン・ダイジェスト一致）を確認する
  // 5. commitHostedMcpSettings() で永続化してから HostedMcpSession.manage() で実適用する
  //    （先に記録→後で実行、の順序によりクラッシュ後も復旧可能）
  async submit(command: HostedMcpCommand): Promise<void> {
    const replay = this.history.find(
      (entry) => entry.command.operationId === command.operationId,
    );
    if (replay) {
      if (JSON.stringify(replay.command) !== JSON.stringify(command))
        throw new HostedMcpConflictError('MCP command identity conflicts.');
      const status = this.status(command.operationId)!;
      if (status.state === 'settled' || status.state === 'failed') return;
      if (this.history.at(-1) !== replay)
        throw new HostedMcpRecoveryRequiredError();
      // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子（Null 合体代入）。
      this.mcp ??= new HostedMcpSession(
        this.options,
        this.session,
        this.admission,
        replay,
        this.hookBroker?.(),
      );
      await this.mcp.manage(replay);
      return;
    }
    const previous = this.history.at(-1);
    if (command.expectedRevision !== (previous?.revision ?? 0))
      throw new HostedMcpConflictError('MCP settings revision conflicts.');
    if (
      (previous &&
        !['settled', 'failed'].includes(
          this.status(previous.command.operationId)!.state,
        )) ||
      this.mcp?.hasPendingOperations() ||
      this.mcp?.hasUnsettledConfigurations ||
      (!previous && this.mcp?.recoveryBlocked)
    )
      throw new HostedMcpRecoveryRequiredError();
    const servers = selectedMcpServers(
      previous?.servers ??
        this.admission.map((pin) => ({ ...pin, state: 'enabled' as const })),
      command,
    );
    const { broker, originalOwner } = this.inventoryBroker();
    const available = await broker.mcpDefinitions(originalOwner);
    const selected = servers.find((pin) => pin.serverId === command.serverId)!;
    if (
      (selected.state === 'enabled' || command.action === 'edit') &&
      !available.some(
        (pin) =>
          pin.serverId === selected.serverId &&
          pin.serverRevision === selected.serverRevision &&
          pin.definitionDigest === selected.definitionDigest,
      )
    )
      throw new HostedMcpConflictError(
        'MCP definition is not published for this Workspace.',
      );
    const settings = await commitHostedMcpSettings(
      this.session,
      command,
      servers,
    );
    this.history = [...this.history, settings];
    this.mcp ??= new HostedMcpSession(
      this.options,
      this.session,
      this.admission,
      settings,
      this.hookBroker?.(),
    );
    await this.mcp.manage(settings);
  }
}
