/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 子セッション（子エージェント / ワークフロー）ランタイムの「構築側」の
// 純粋関数群（I/O なし）。
// - 起動入力エンベロープ（ChildLaunchEnvelope / WorkflowLaunchEnvelope）のエンコード・デコード
// - 公開起動スナップショット（モデル経路・承認モード・拡張エージェント）の検証
// - 起動の受け入れ判定（admitChildLaunch: 深さ・同時実行数・累計起動数・サイズ・ワークスペースモード）
// - managed-child_run / managed-child_acceptance レコードの各改訂ボディの組み立て
//   （launch → dispatch → attach → settle/fail/cancel/recovery_blocked → delivery 各段階）
// 実際の書き込みは packages/cli/src/serve/hosted-child-agent-session.ts がこれらを使って行う。
// 検証側は managed-child-run-record.ts と managed-child-acceptance-record.ts。
import {
  type ChildAgentRun,
  type ChildAgentStopReason,
  type ChildCompletion,
  type ChildSessionRun,
  type ChildWorkspaceMode,
  type WorkflowRun,
} from './managed-child-run-record.js';
import type { ChildAcceptance } from './managed-child-acceptance-record.js';
import {
  parseDefinitionPin,
  type DefinitionPin,
} from './managed-extension-record.js';
import {
  parseManagedExtensionPin,
  type ManagedExtensionPin,
} from './managed-extension-package.js';
import {
  assertManagedSessionDurableRef,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';

// H4b of #12827: the pure construction side of the six child operations —
// every revision body the child Session runtime commits, plus the launch
// admission bounds and the idempotency identities the control plane's relay
// derives from them. Writers go through the verb funnel
// (packages/cli/src/serve/hosted-child-agent-session.ts), which serializes
// these builders onto `commitExtensionRecord`; the Java store replays the
// same bodies for its own checks. See
// docs/design/2026-10-07-managed-child-session-runtime.md.
//
// 日本語
// #12827 の H4b: 6 つの子操作の純粋な構築側。子セッションランタイムがコミットするすべての改訂ボディと、
// 起動受け入れの上限値、およびコントロールプレーンの中継（relay）がそこから導く冪等性識別子を扱う。
// 書き込み側は動詞の漏斗（packages/cli/src/serve/hosted-child-agent-session.ts）を経由し、そこで
// これらのビルダーが `commitExtensionRecord` 上に直列化される。Java のストアも自身の検査のために
// 同じボディをリプレイする。docs/design/2026-10-07-managed-child-session-runtime.md を参照。

/** The launch admission and copy bounds of the first runtime slice. （最初のランタイムスライスにおける起動受け入れとコピーの上限値） */
export const MANAGED_CHILD_LIMITS = Object.freeze({
  /** The contract cap is 8; the first runtime slice admits depth 1 only. （契約上の上限は 8 だが、最初のスライスでは深さ 1（孫を作らない）のみ許可） */
  maxDepth: 1,
  maxActivePerScope: 4,
  /**
   * The launches one owner scope may make over the Session's lifetime
   * (H4c): every committed child Session run counts, ended or not, since
   * each one cost a creation attempt and grows the journal its rebuild
   * replays.
   *
   * 日本語
   * 1 つの所有スコープがセッションの存続期間中に行える起動回数（H4c）: 終了済みかどうかに関係なく、
   * コミットされた子セッション実行はすべて数える。どれも作成の試行コストがかかり、再構築時に
   * リプレイされるジャーナルを増やすため。
   */
  maxLaunchesPerScope: 64,
  maxEnvelopeBytes: 32 * 1024,
  maxDescriptionBytes: 512,
  // The result copy is pinned to the parent Session's durable inline
  // bound, never wider: a copy the resource store cannot inline takes the
  // relay's quota refusal with its proven classification instead of a
  // deterministic publish failure on every retry.
  // 結果のコピーは親セッションの永続インライン上限に固定し、それより広げない: リソースストアが
  // インライン化できないコピーは、再試行のたびに決定的に publish が失敗するのではなく、
  // 分類が証明された中継のクォータ拒否として扱われる。
  maxResultBytes: 64 * 1024,
} as const);

/**
 * The workspace isolation policies a launch may name. `worktree` (#13753
 * I2) also needs a host that serves child Workspaces, and `snapshot` (I3)
 * one that serves read-only snapshots as well.
 *
 * 日本語
 * 起動時に指定できるワークスペース分離ポリシー。`worktree`（#13753 I2）は子ワークスペースを提供する
 * ホストも必要で、`snapshot`（I3）はさらに読み取り専用スナップショットも提供するホストが必要。
 */
export const MANAGED_CHILD_ADMITTED_WORKSPACE_MODES: readonly ChildWorkspaceMode[] =
  Object.freeze(['shared', 'worktree', 'snapshot']);

// 【補足】子が使うモデルの接続経路（認証種別・エンドポイントのダイジェスト・プロバイダーピン）。
// origin は元のモデル経路（別モデルへ切り替えた場合などの由来）【推測】。秘密情報そのものは含まず、
// ダイジェスト（SHA-256 16 進）だけを持つ。
export interface PublicChildModelRoute {
  readonly authType: string;
  readonly endpointDigest: string;
  readonly providerPin: string;
  readonly origin?: {
    readonly modelId: string;
    readonly authType: string;
    readonly endpointDigest: string;
    readonly providerPin: string;
  };
}

// 【補足】モデル経路の厳格な検証。origin がある場合は再帰的に同じ検証を適用する。
export function parsePublicChildModelRoute(
  value: unknown,
): PublicChildModelRoute {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ManagedSessionRecordError('Invalid public child model route.');
  }
  const route = value as Record<string, unknown>;
  if (
    Object.keys(route).sort().join(',') !==
      (Object.hasOwn(route, 'origin')
        ? 'authType,endpointDigest,origin,providerPin'
        : 'authType,endpointDigest,providerPin') ||
    typeof route['authType'] !== 'string' ||
    !/^[a-z][a-z0-9_-]{0,63}$/.test(route['authType']) ||
    typeof route['endpointDigest'] !== 'string' ||
    !/^[a-f0-9]{64}$/.test(route['endpointDigest']) ||
    typeof route['providerPin'] !== 'string' ||
    !/^[a-f0-9]{64}$/.test(route['providerPin'])
  ) {
    throw new ManagedSessionRecordError('Invalid public child model route.');
  }
  let origin: PublicChildModelRoute['origin'];
  if (Object.hasOwn(route, 'origin')) {
    const value = route['origin'];
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new ManagedSessionRecordError('Invalid public child model origin.');
    const source = value as Record<string, unknown>;
    if (
      Object.keys(source).sort().join(',') !==
        'authType,endpointDigest,modelId,providerPin' ||
      typeof source['modelId'] !== 'string' ||
      !source['modelId'].trim() ||
      source['modelId'].length > 128
    )
      throw new ManagedSessionRecordError('Invalid public child model origin.');
    origin = Object.freeze({
      modelId: source['modelId'],
      ...parsePublicChildModelRoute({
        authType: source['authType'],
        endpointDigest: source['endpointDigest'],
        providerPin: source['providerPin'],
      }),
    });
  }
  return Object.freeze({
    authType: route['authType'] as string,
    endpointDigest: route['endpointDigest'] as string,
    providerPin: route['providerPin'] as string,
    ...(origin ? { origin } : {}),
  });
}

// 【補足】公開 API 経由で起動された子に引き継ぐ、親の起動時設定のスナップショット。
// version 2 では拡張機能（extension）由来のエージェント定義（extensionAgent）を含む。
// approvalMode はツール実行の承認モード（default / auto-edit / yolo）。
export interface PublicChildLaunchSnapshot {
  readonly version: 1 | 2;
  readonly sourcePromptId: string;
  readonly approvalMode: 'default' | 'auto-edit' | 'yolo';
  readonly approvalRevision: number;
  readonly modelId: string;
  readonly modelRevision: number;
  readonly modelRoute: PublicChildModelRoute;
  readonly skillsRef: ManagedSessionDurableRef | null;
  readonly extensionAgent?: PublicChildExtensionAgent;
}

// 【補足】拡張機能が提供するエージェントの記述子（設定改訂・バンドル・寄与物・名前・使えるツール名）。
export interface PublicChildExtensionAgent {
  readonly configRevision: number;
  readonly bundleRef: ManagedSessionDurableRef;
  readonly pin: ManagedExtensionPin;
  readonly contributionsRef: ManagedSessionDurableRef;
  readonly agentName: string;
  readonly toolNames: readonly string[];
}

export function parsePublicChildExtensionAgent(
  value: unknown,
): PublicChildExtensionAgent {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ManagedSessionRecordError('Invalid extension agent descriptor.');
  const fields = value as Record<string, ManagedSessionJsonValue>;
  if (
    Object.keys(fields).sort().join(',') !==
      'agentName,bundleRef,configRevision,contributionsRef,pin,toolNames' ||
    !Number.isSafeInteger(fields['configRevision']) ||
    Number(fields['configRevision']) < 1 ||
    typeof fields['agentName'] !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(fields['agentName']) ||
    !Array.isArray(fields['toolNames']) ||
    fields['toolNames'].length > 256 ||
    fields['toolNames'].some(
      (name) =>
        typeof name !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(name),
    ) ||
    new Set(fields['toolNames']).size !== fields['toolNames'].length
  )
    throw new ManagedSessionRecordError('Invalid extension agent descriptor.');
  const bundleRef = assertManagedSessionDurableRef(
    fields['bundleRef'],
    'extension agent bundle',
  );
  const contributionsRef = assertManagedSessionDurableRef(
    fields['contributionsRef'],
    'extension agent contributions',
  );
  if (
    bundleRef.kind !== 'managed-extension-config-bundle' ||
    bundleRef.schemaVersion !== 1 ||
    contributionsRef.kind !== 'managed-extension-contributions' ||
    contributionsRef.schemaVersion !== 1
  )
    throw new ManagedSessionRecordError('Invalid extension agent references.');
  return Object.freeze({
    configRevision: fields['configRevision'] as number,
    bundleRef,
    pin: parseManagedExtensionPin(fields['pin']),
    contributionsRef,
    agentName: fields['agentName'],
    toolNames: Object.freeze([...(fields['toolNames'] as string[])]),
  });
}

// 【補足】child_agent 起動入力（inputRef の中身）: 説明、最初のプロンプト、定義ピン、公開起動スナップショット。
export interface ChildLaunchEnvelope {
  readonly description: string;
  readonly prompt: string;
  readonly definition: DefinitionPin;
  readonly publicLaunch?: PublicChildLaunchSnapshot;
}

// 【補足】公開起動スナップショットの検証。version によって必須キー集合が変わる。
function parsePublicChildLaunch(value: unknown): PublicChildLaunchSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ManagedSessionRecordError(
      'Invalid public child launch snapshot.',
    );
  }
  const fields = value as Record<string, unknown>;
  if (
    Object.keys(fields).sort().join(',') !==
      (fields['version'] === 2
        ? 'approvalMode,approvalRevision,extensionAgent,modelId,modelRevision,modelRoute,skillsRef,sourcePromptId,version'
        : 'approvalMode,approvalRevision,modelId,modelRevision,modelRoute,skillsRef,sourcePromptId,version') ||
    (fields['version'] !== 1 && fields['version'] !== 2) ||
    typeof fields['sourcePromptId'] !== 'string' ||
    !fields['sourcePromptId'].trim() ||
    fields['sourcePromptId'].length > 144 ||
    typeof fields['approvalMode'] !== 'string' ||
    !['default', 'auto-edit', 'yolo'].includes(fields['approvalMode']) ||
    typeof fields['modelId'] !== 'string' ||
    !fields['modelId'].trim() ||
    fields['modelId'].length > 128 ||
    !Number.isSafeInteger(fields['approvalRevision']) ||
    (fields['approvalRevision'] as number) < 0 ||
    !Number.isSafeInteger(fields['modelRevision']) ||
    (fields['modelRevision'] as number) < 0
  ) {
    throw new ManagedSessionRecordError(
      'Invalid public child launch snapshot.',
    );
  }
  parsePublicChildModelRoute(fields['modelRoute']);
  if (fields['version'] === 2)
    parsePublicChildExtensionAgent(fields['extensionAgent']);
  if (fields['skillsRef'] !== null) {
    const ref = assertManagedSessionDurableRef(
      fields['skillsRef'] as ManagedSessionJsonValue,
      'child Skills',
    );
    if (ref.kind !== 'managed-agent-skills' || ref.schemaVersion !== 1) {
      throw new ManagedSessionRecordError(
        'Invalid public child Skills snapshot.',
      );
    }
  }
  return Object.freeze({ ...fields }) as unknown as PublicChildLaunchSnapshot;
}

/**
 * The `inputRef` content of a `workflow` launch (#13803 decision 3): the
 * workflow to run and its arguments, as the sibling closed shape of
 * {@link ChildLaunchEnvelope}. The pin repeats the record's `run.definition`
 * by construction — one computation site feeds both — and the script bytes
 * it digests are the bytes the child executes.
 *
 * 日本語
 * `workflow` 起動の `inputRef` の中身（#13803 決定事項 3）: 実行するワークフローとその引数で、
 * {@link ChildLaunchEnvelope} と並ぶ閉じた形。ピンは構築上レコードの `run.definition` と同じものを
 * 繰り返す（1 か所の計算結果が両方に渡される）。また、ピンがダイジェストするスクリプトのバイト列は、
 * 子が実行するバイト列そのものである。
 */
export interface WorkflowLaunchEnvelope {
  readonly definition: DefinitionPin;
  /** The deterministic JS body the ordinary path's inline mode runs. （通常経路のインラインモードが実行する、決定的な JS 本体） */
  readonly script: string;
  /** The structured value bound to the script's `args` global; null when absent. （スクリプトのグローバル `args` に束縛される構造化値。無い場合は null） */
  readonly args: unknown;
}

/**
 * The `inputRef` content: the launch input a child Session's first turn
 * receives, bounded JSON. Defined at commit time and immutable for the
 * whole chain, so the bytes here are the chain's only launch evidence.
 *
 * 日本語
 * `inputRef` の中身: 子セッションの最初のターンが受け取る起動入力で、サイズ制限付き JSON。
 * コミット時に確定し、チェーン全体を通じて不変なので、ここのバイト列がチェーン唯一の起動の証拠となる。
 */
export function encodeChildLaunchEnvelope(
  envelope: ChildLaunchEnvelope,
): Buffer {
  if (
    Buffer.byteLength(envelope.description, 'utf8') >
    MANAGED_CHILD_LIMITS.maxDescriptionBytes
  ) {
    throw new ManagedSessionRecordError(
      `Child launch description exceeds ${MANAGED_CHILD_LIMITS.maxDescriptionBytes} bytes (byte_limit).`,
    );
  }
  const bytes = Buffer.from(
    JSON.stringify({
      description: envelope.description,
      prompt: envelope.prompt,
      definition: envelope.definition,
      ...(envelope.publicLaunch === undefined
        ? {}
        : {
            publicLaunch: parsePublicChildLaunch(envelope.publicLaunch),
          }),
    }),
    'utf8',
  );
  if (bytes.byteLength > MANAGED_CHILD_LIMITS.maxEnvelopeBytes) {
    throw new ManagedSessionRecordError(
      `Child launch envelope exceeds ${MANAGED_CHILD_LIMITS.maxEnvelopeBytes} bytes (byte_limit).`,
    );
  }
  return bytes;
}

/** Decodes one launch envelope, as the child Session's creation reads it. （子セッション作成時に読むのと同じ形で、起動エンベロープを 1 つデコードする） */
export function decodeChildLaunchEnvelope(bytes: Buffer): ChildLaunchEnvelope {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ManagedSessionRecordError('Child launch envelope must be JSON.');
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new ManagedSessionRecordError(
      'Child launch envelope must be a JSON object.',
    );
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (
    keys.join(',') !== 'definition,description,prompt' &&
    keys.join(',') !== 'definition,description,prompt,publicLaunch'
  ) {
    throw new ManagedSessionRecordError(
      'Child launch envelope must have exactly description, prompt and definition.',
    );
  }
  if (
    typeof record['description'] !== 'string' ||
    typeof record['prompt'] !== 'string'
  ) {
    throw new ManagedSessionRecordError(
      'Child launch description and prompt must be text.',
    );
  }
  const definition = record['definition'];
  if (
    typeof definition !== 'object' ||
    definition === null ||
    typeof (definition as Record<string, unknown>)['definitionId'] !==
      'string' ||
    typeof (definition as Record<string, unknown>)['definitionRevision'] !==
      'number' ||
    typeof (definition as Record<string, unknown>)['definitionDigest'] !==
      'string'
  ) {
    throw new ManagedSessionRecordError(
      'Child launch definition must pin an id, a revision and a digest.',
    );
  }
  return Object.freeze({
    description: record['description'],
    prompt: record['prompt'],
    definition: Object.freeze({ ...(definition as DefinitionPin) }),
    ...(record['publicLaunch'] === undefined
      ? {}
      : {
          publicLaunch: parsePublicChildLaunch(record['publicLaunch']),
        }),
  });
}

/**
 * Encodes one workflow launch envelope: defined at commit time and immutable
 * for the whole chain, so the bytes here are the chain's only launch evidence.
 *
 * 日本語
 * ワークフロー起動エンベロープを 1 つエンコードする: コミット時に確定し、チェーン全体を通じて
 * 不変なので、ここのバイト列がチェーン唯一の起動の証拠となる。
 */
export function encodeWorkflowLaunchEnvelope(
  envelope: WorkflowLaunchEnvelope,
): Buffer {
  let serialized: string;
  try {
    serialized = JSON.stringify(
      {
        definition: envelope.definition,
        script: envelope.script,
        args: envelope.args ?? null,
      },
      // JSON.stringify silently DROPS function- and symbol-valued members
      // and rewrites a non-finite number as null instead of throwing;
      // without this replacer the encoder could emit bytes its own decoder
      // refuses, or (worse) launch evidence that carries other arguments
      // than the caller passed.
      // JSON.stringify は関数やシンボル値のメンバーを黙って「落とし」、非有限数（NaN/Infinity）を
      // 例外ではなく null に書き換える。この replacer が無いと、エンコーダーが自分のデコーダーが
      // 拒否するバイト列を出力したり、（さらに悪いことに）呼び出し側が渡したものと違う引数を運ぶ
      // 起動の証拠を作ったりしうる。
      (_key, value: unknown) => {
        if (
          typeof value === 'function' ||
          typeof value === 'symbol' ||
          (typeof value === 'number' && !Number.isFinite(value))
        ) {
          throw new ManagedSessionRecordError(
            'Workflow launch arguments must be JSON values (byte_limit).',
          );
        }
        return value;
      },
    );
  } catch (cause) {
    if (cause instanceof ManagedSessionRecordError) {
      throw cause;
    }
    throw new ManagedSessionRecordError(
      'Workflow launch arguments must be JSON-serializable (byte_limit).',
    );
  }
  const bytes = Buffer.from(serialized, 'utf8');
  if (bytes.byteLength > MANAGED_CHILD_LIMITS.maxEnvelopeBytes) {
    throw new ManagedSessionRecordError(
      `Workflow launch envelope exceeds ${MANAGED_CHILD_LIMITS.maxEnvelopeBytes} bytes (byte_limit).`,
    );
  }
  return bytes;
}

/**
 * Decodes one workflow launch envelope, as the child Session's creation
 * reads it. Consumers branch on the record kind, never on the envelope's
 * shape: this closed shape answers exactly `kind: "workflow"` records.
 *
 * 日本語
 * 子セッション作成時に読むのと同じ形で、ワークフロー起動エンベロープを 1 つデコードする。利用側は
 * エンベロープの形ではなくレコードの kind で分岐する: この閉じた形はちょうど `kind: "workflow"` の
 * レコードに対応する。
 */
export function decodeWorkflowLaunchEnvelope(
  bytes: Buffer,
): WorkflowLaunchEnvelope {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new ManagedSessionRecordError(
      'Workflow launch envelope must be JSON.',
    );
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new ManagedSessionRecordError(
      'Workflow launch envelope must be a JSON object.',
    );
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(',') !== 'args,definition,script') {
    throw new ManagedSessionRecordError(
      'Workflow launch envelope must have exactly definition, script and args.',
    );
  }
  // The record layer's pin parser, so the envelope cannot widen a pin the
  // run record itself would refuse.
  // レコード層のピンパーサーを使うので、実行レコード自体が拒否するようなピンを
  // エンベロープ側で緩めて受け入れることはできない。
  const definition = parseDefinitionPin(
    record['definition'],
    'Workflow launch definition',
  );
  if (typeof record['script'] !== 'string' || record['script'].length === 0) {
    throw new ManagedSessionRecordError(
      'Workflow launch script must be non-empty text.',
    );
  }
  return Object.freeze({
    definition,
    script: record['script'],
    args: record['args'] as unknown,
  });
}

/** The reason a launch admission refuses, in the H0b quota vocabulary. （起動受け入れの拒否理由。H0b のクォータ用語で表す） */
export type ChildAdmissionRefusal =
  | 'closing'
  | 'depth_limit'
  | 'count_limit'
  | 'budget_exhausted'
  | 'byte_limit'
  | 'workspace_mode'
  | 'definition_scope';

/** What a launch admission answers: the refusal, or the admitted inputs. （起動受け入れの回答: 拒否、または受け入れ） */
// 【補足】`admitted` を判別子とする判別可能ユニオン。`if (!result.admitted)` の分岐内では
// TypeScript が reason プロパティの存在を認識する。
export type ChildAdmission =
  | { readonly admitted: true }
  | { readonly admitted: false; readonly reason: ChildAdmissionRefusal };

/** The launch checks that run before any record commits. （レコードをコミットする前に行う起動チェック） */
// 【補足】判定の優先順: 終了処理中 → ワークスペースモード → 定義スコープ → 深さ →
// 累計起動数（回復しない）→ 同時実行数（後で空く可能性あり）→ エンベロープサイズ。
export function admitChildLaunch(params: {
  readonly closing: boolean;
  readonly depth: number;
  readonly activeInScope: number;
  /** Every child Session run this scope ever committed, ended or not. （このスコープがこれまでにコミットした全子セッション実行数（終了済みを含む）） */
  readonly launchedInScope: number;
  readonly envelopeBytes: number;
  readonly workspaceMode: ChildWorkspaceMode;
  /** The control plane serves child Workspaces, so `worktree` can run. （コントロールプレーンが子ワークスペースを提供するので `worktree` を実行できる） */
  readonly childWorkspaces: boolean;
  /**
   * The control plane also serves read-only snapshots, so `snapshot` can
   * run; it counts only beside `childWorkspaces`.
   *
   * 日本語
   * コントロールプレーンが読み取り専用スナップショットも提供するので `snapshot` を実行できる。
   * `childWorkspaces` と併せて真のときのみ意味を持つ。
   */
  readonly childSnapshots: boolean;
  readonly sameDefinition: boolean;
}): ChildAdmission {
  if (params.closing) return { admitted: false, reason: 'closing' };
  if (
    !MANAGED_CHILD_ADMITTED_WORKSPACE_MODES.includes(params.workspaceMode) ||
    (params.workspaceMode === 'worktree' && !params.childWorkspaces) ||
    (params.workspaceMode === 'snapshot' &&
      !(params.childWorkspaces && params.childSnapshots))
  ) {
    return { admitted: false, reason: 'workspace_mode' };
  }
  if (!params.sameDefinition) {
    return { admitted: false, reason: 'definition_scope' };
  }
  if (params.depth > MANAGED_CHILD_LIMITS.maxDepth) {
    return { admitted: false, reason: 'depth_limit' };
  }
  // The spent budget never recovers, so it is reported ahead of the
  // concurrency cap, which a later launch may find cleared.
  // 使い切った予算は回復しないので、後の起動では解消しているかもしれない同時実行上限よりも先に報告する。
  if (params.launchedInScope >= MANAGED_CHILD_LIMITS.maxLaunchesPerScope) {
    return { admitted: false, reason: 'budget_exhausted' };
  }
  if (params.activeInScope >= MANAGED_CHILD_LIMITS.maxActivePerScope) {
    return { admitted: false, reason: 'count_limit' };
  }
  if (params.envelopeBytes > MANAGED_CHILD_LIMITS.maxEnvelopeBytes) {
    return { admitted: false, reason: 'byte_limit' };
  }
  return { admitted: true };
}

export interface ChildRunBinding {
  readonly runtimeBindingId: string;
  /** Decimal text, so a 64-bit value never passes through Number. （10 進文字列。64 ビット値が Number（倍精度浮動小数点）を経由して精度を失わないようにするため） */
  readonly generation: string;
}

/** Revision 1 (`startChildRun`): the launch intent before any side effect. （改訂 1（`startChildRun`）: 副作用を起こす前の起動意図） */
// 【補足】状態: run.state=admitted、execution=intent、delivery=planned。深さは常に 1。
export function childLaunchBody(params: {
  readonly childRunId: string;
  readonly ownerScopeId: string;
  readonly rootSessionId: string;
  readonly completion: ChildCompletion;
  readonly inputRef: ManagedSessionDurableRef;
  readonly workspaceMode: ChildWorkspaceMode;
  readonly workingDirectory: string;
  readonly executionCallId: string;
  readonly definition: DefinitionPin;
}): ChildAgentRun {
  return Object.freeze({
    kind: 'child_agent',
    childRunId: params.childRunId,
    ownerScopeId: params.ownerScopeId,
    rootSessionId: params.rootSessionId,
    depth: 1,
    completion: params.completion,
    inputRef: params.inputRef,
    workspaceMode: params.workspaceMode,
    workingDirectory: params.workingDirectory,
    childSessionId: null,
    predecessorChildRunId: null,
    resultVersion: 1,
    resultRef: null,
    terminalReceiptRef: null,
    stopReason: null,
    stopRequested: false,
    run: Object.freeze({
      state: 'admitted',
      reason: null,
      definition: Object.freeze({ ...params.definition }),
      executionCallId: params.executionCallId,
      effectId: null,
      dispatchId: null,
      deliveryId: null,
      execution: 'intent',
      runtime: null,
      delivery: Object.freeze({ target: 'session', state: 'planned' }),
    }),
  });
}

/**
 * Revision 1 (`startChildRun` of a `workflow` launch): the launch intent
 * before any side effect. Structurally identical to {@link childLaunchBody}
 * except the kind and the pin's presence from this opening revision — the
 * contract refuses a workflow chain whose first revision lacks the pin
 * (#13803 K3, H4c's parse rule), so the builder takes the pin the admission
 * computed from the exact script bytes the envelope carries.
 *
 * 日本語
 * 改訂 1（`workflow` 起動の `startChildRun`）: 副作用を起こす前の起動意図。kind と、最初の改訂から
 * ピンが存在する点を除けば {@link childLaunchBody} と構造的に同一。契約は最初の改訂にピンを欠く
 * ワークフローチェーンを拒否する（#13803 K3、H4c の解析ルール）ので、このビルダーは、エンベロープが
 * 運ぶスクリプトのバイト列そのものから受け入れ処理が計算したピンを受け取る。
 * 【補足】ワークフローのワークスペースモードは常に 'shared'。
 */
export function workflowLaunchBody(params: {
  readonly childRunId: string;
  readonly ownerScopeId: string;
  readonly rootSessionId: string;
  readonly completion: ChildCompletion;
  readonly inputRef: ManagedSessionDurableRef;
  readonly workingDirectory: string;
  readonly executionCallId: string;
  readonly definition: DefinitionPin;
}): WorkflowRun {
  return Object.freeze({
    ...childLaunchBody({ ...params, workspaceMode: 'shared' }),
    kind: 'workflow',
  });
}

/**
 * `continueChildRun` (H4d): the launch intent of a new run that continues a
 * completed one. It keeps the predecessor's kind, scope, tree, workspace and
 * definition — the commit-time rules refuse anything else — and carries its
 * own launch input, the continuation's first prompt. A completed predecessor
 * was dispatched, so it carries its definition pin. The producer still owes
 * the launch admission (closing, quotas) before it commits.
 *
 * 日本語
 * `continueChildRun`（H4d）: 完了した実行を継続する新しい実行の起動意図。先行実行の kind・スコープ・
 * ツリー・ワークスペース・定義を引き継ぎ（コミット時のルールはそれ以外を拒否する）、独自の起動入力
 * （継続の最初のプロンプト）を持つ。完了した先行実行はディスパッチ済みなので定義ピンを持っている。
 * 生成側はコミット前に起動受け入れ（終了処理中か、クォータ）を別途行う必要がある。
 */
export function childContinuationBody(
  predecessor: ChildSessionRun,
  params: {
    readonly childRunId: string;
    readonly completion: ChildCompletion;
    readonly inputRef: ManagedSessionDurableRef;
    readonly executionCallId: string;
  },
): ChildSessionRun {
  const launch = childLaunchBody({
    childRunId: params.childRunId,
    ownerScopeId: predecessor.ownerScopeId,
    rootSessionId: predecessor.rootSessionId,
    completion: params.completion,
    inputRef: params.inputRef,
    workspaceMode: predecessor.workspaceMode,
    workingDirectory: predecessor.workingDirectory,
    executionCallId: params.executionCallId,
    definition: predecessor.run.definition!,
  });
  return Object.freeze({
    ...launch,
    kind: predecessor.kind,
    depth: predecessor.depth,
    predecessorChildRunId: predecessor.childRunId,
  });
}

/** Revision 2: the control plane admitted the idempotent creation. （改訂 2: コントロールプレーンが冪等な作成を受け入れた） */
// 【補足】run.state=running、execution=dispatch_started、ランタイムバインディングを設定。
export function childDispatchBody(
  previous: ChildSessionRun,
  params: { readonly dispatchId: string; readonly runtime: ChildRunBinding },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    run: Object.freeze({
      ...previous.run,
      state: 'running',
      dispatchId: params.dispatchId,
      execution: 'dispatch_started',
      runtime: Object.freeze({ ...params.runtime }),
    }),
  });
}

/** Revision 3: the child Session's Harness is confirmed live. （改訂 3: 子セッションのハーネスが稼働中であることを確認した） */
// 【補足】childSessionId を設定し、execution=running_attached。
export function childAttachBody(
  previous: ChildSessionRun,
  params: { readonly childSessionId: string },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    childSessionId: params.childSessionId,
    run: Object.freeze({
      ...previous.run,
      execution: 'running_attached',
    }),
  });
}

/** `commitChildResult`: the unique logical terminal result, with the
 * parent-held copies and the delivery handed to accepting in one step. （`commitChildResult`: 唯一の論理的な終端結果。親が保持するコピーを設定し、配信を 1 ステップで accepting に渡す） */
export function childSettleCompletedBody(
  previous: ChildSessionRun,
  params: {
    readonly resultRef: ManagedSessionDurableRef;
    readonly terminalReceiptRef: ManagedSessionDurableRef;
  },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    stopReason: 'completed',
    resultRef: params.resultRef,
    terminalReceiptRef: params.terminalReceiptRef,
    run: Object.freeze({
      ...previous.run,
      state: 'settled',
      execution: 'settled',
      delivery: Object.freeze({ target: 'session', state: 'accepting' }),
    }),
  });
}

/** Whether a settlement's naming of the minted Session is replay-safe:
 * the same id restates, a different one conflicts, never overwrites. （確定処理が発行済みセッションを名指しする操作がリプレイ安全であることを保証する: 同じ ID なら再記述、違う ID なら衝突として例外、上書きは決してしない） */
function adoptChildSessionId(
  previous: ChildSessionRun,
  childSessionId: string | undefined,
  verb: string,
): string | null {
  if (childSessionId === undefined) return previous.childSessionId;
  if (
    previous.childSessionId !== null &&
    previous.childSessionId !== childSessionId
  ) {
    throw new ManagedSessionRecordError(
      `Child run ${verb} cannot rename the Session it already named.`,
    );
  }
  return childSessionId;
}

/** A proven failure; a pre-creation failure lands on not_started_proven.
 * `quota_exceeded` must carry its quota reason; the other failures carry
 * none. A never-started settlement may name the Session the creation
 * minted — the lineage is what the close cascade and the relay owe their
 * close admissions to, and an unnamed mint would orphan it. */
// 日本語
// 証明された失敗。作成前の失敗は not_started_proven になる。`quota_exceeded` はクォータの理由を
// 必ず持ち、それ以外の失敗は理由を持たない。未起動の確定でも、作成時に発行されたセッションを
// 名指ししてよい: その系譜こそ、終了の連鎖処理と中継が終了受け入れを負う対象であり、名指しされない
// 発行済みセッションは孤児になってしまう。
// 【補足】Extract<T, U> は T のユニオンから U に当てはまるものだけを取り出すユーティリティ型。
export function childFailBody(
  previous: ChildSessionRun,
  params: {
    readonly stopReason: Extract<
      ChildAgentStopReason,
      'creation_failed' | 'child_failed' | 'quota_exceeded'
    >;
    readonly reason: ChildSessionRun['run']['reason'];
    readonly started: boolean;
    readonly childSessionId?: string;
  },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    stopReason: params.stopReason,
    childSessionId: adoptChildSessionId(
      previous,
      params.childSessionId,
      'failure',
    ),
    run: Object.freeze({
      ...previous.run,
      state: 'failed',
      reason: params.reason,
      execution: params.started ? 'settled' : 'not_started_proven',
      delivery: Object.freeze({ target: 'session', state: 'cancelled' }),
    }),
  });
}

/** A stop was requested of the owner; set once, never cleared. （所有者に停止が要求された。一度立てたら解除しない） */
export function childStopRequestedBody(
  previous: ChildSessionRun,
): ChildSessionRun {
  return Object.freeze({ ...previous, stopRequested: true });
}

/**
 * `cancelChildRun`/`closeChildScope` settlement: the request was honored.
 * The stop request folds in (it may only ever be set, and the successorship
 * keeps earlier requests); a request the cascade wants durable early still
 * rides the separate {@link childStopRequestedBody} revision.
 *
 * 日本語
 * `cancelChildRun`/`closeChildScope` の確定: 要求が受け入れられた。停止要求はここに含めて立てる
 * （立てることしかできず、後続ルールが以前の要求を保持する）。連鎖処理が早めに永続化したい要求は、
 * 別の {@link childStopRequestedBody} 改訂で記録する。
 */
export function childCancelBody(
  previous: ChildSessionRun,
  params: { readonly started: boolean; readonly childSessionId?: string },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    stopReason: 'stop_requested',
    stopRequested: true,
    childSessionId: adoptChildSessionId(
      previous,
      params.childSessionId,
      'close',
    ),
    run: Object.freeze({
      ...previous.run,
      state: 'cancelled',
      execution: params.started ? 'settled' : 'not_started_proven',
      delivery: Object.freeze({ target: 'session', state: 'cancelled' }),
    }),
  });
}

/**
 * #14387: the recovery-blocked settlement — the Harness generation running
 * this child was lost and its execution's outcome stays unwitnessed (the
 * workflow kind's in-process work leaves no witness on a new generation).
 * The run is blocked, never ended: no stop reason, the delivery is not
 * cancelled, and the execution stays provably unknown so a later revision
 * could still settle the run if evidence ever arrived.
 *
 * 日本語
 * #14387: 回復ブロック状態での確定。この子を動かしていたハーネスの世代が失われ、実行の結果は
 * 目撃されないまま（workflow 種別のプロセス内作業は新しい世代に痕跡を残さない）。run は終了ではなく
 * ブロック状態: 停止理由なし、配信はキャンセルされず、実行は「証明可能に不明（outcome_unknown）」の
 * ままなので、後で証拠が届けば後の改訂で run を確定させることもできる。
 */
export function childRecoveryBlockedBody(
  previous: ChildSessionRun,
  params: {
    readonly reason: ChildSessionRun['run']['reason'];
    readonly childSessionId?: string;
  },
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    childSessionId: adoptChildSessionId(
      previous,
      params.childSessionId,
      'recovery_blocked',
    ),
    run: Object.freeze({
      ...previous.run,
      state: 'recovery_blocked',
      reason: params.reason,
      execution: 'outcome_unknown',
    }),
  });
}

/** One delivery step on an ended run: accepting → accepted → consumed, or
 * a pre-acceptance step into unknown (the relay's retry vocabulary). （終了した run の配信を 1 段進める: accepting → accepted → consumed、または受領前に unknown へ（中継の再試行用語）） */
export function childDeliveryBody(
  previous: ChildSessionRun,
  state: 'accepted' | 'consumed' | 'unknown',
): ChildSessionRun {
  return Object.freeze({
    ...previous,
    run: Object.freeze({
      ...previous.run,
      delivery: Object.freeze({ target: 'session', state }),
    }),
  });
}

/** `acceptChildResult` revision 1: the settled, already-accepted receipt. （`acceptChildResult` 改訂 1: settled で既に accepted の受領レコード） */
// 【補足】completion が 'tool' なら、結果を返す先として子を起動した親のツール呼び出し ID を記録する。
export function childAcceptanceBody(
  child: ChildSessionRun,
  params: {
    readonly contentRef: ManagedSessionDurableRef;
    readonly terminalReceiptRef: ManagedSessionDurableRef;
  },
): ChildAcceptance {
  return Object.freeze({
    childRunId: child.childRunId,
    parentScopeId: child.ownerScopeId,
    parentExecutionCallId:
      child.completion === 'tool' ? child.run.executionCallId : null,
    resultVersion: child.resultVersion,
    contentRef: params.contentRef,
    contentDigest: params.contentRef.digest,
    terminalReceiptRef: params.terminalReceiptRef,
    run: Object.freeze({
      state: 'settled',
      reason: null,
      definition: null,
      executionCallId: null,
      effectId: null,
      dispatchId: null,
      deliveryId: null,
      execution: null,
      runtime: null,
      delivery: Object.freeze({ target: 'session', state: 'accepted' }),
    }),
  });
}

/** The acceptance's only successor: the consumption of the original. （受領レコードの唯一の後続: 元の受領を消費済みにする） */
export function childAcceptanceConsumedBody(
  previous: ChildAcceptance,
): ChildAcceptance {
  return Object.freeze({
    ...previous,
    run: Object.freeze({
      ...previous.run,
      delivery: Object.freeze({ target: 'session', state: 'consumed' }),
    }),
  });
}
