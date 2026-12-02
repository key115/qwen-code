/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertManagedSessionDurableRef,
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
  type ManagedSessionJsonValue,
} from './managed-session-records.js';
import type { ManagedHookCatalogPin } from './managed-hook-protocol.js';
import type { ManagedPackageContributions } from '../extension/managed-package.js';
import type { OperationGrant } from './managed-extension-record.js';

// 96 entries (32 live + 64 tombstones) is the largest total whose worst-case
// effective bundle - widest ids, revisions and digests, plus 32 package views,
// 32 prepared pins and 16 base pins - stays inside the 64 KiB inline bound. The
// bundle carries the retained array once, from independentMcpSelections.
// Fully-optioned package pins (settingsRevision) plus per-package degradation
// can push the synthetic worst case past the bound; the publish-time capacity
// guard rejects that corner fail-closed, and the reachable content-only shape
// (empty effective MCP list) stays inside - pinned by the byte-boundary test.
//
// 日本語
// 96 エントリ（有効 32 + 墓標 tombstone 64）は、最悪ケースの実効バンドル — 最も長い ID・
// リビジョン・ダイジェストに加え、32 個のパッケージビュー、32 個の準備済みピン、16 個のベースピン —
// が 64 KiB のインライン上限に収まる最大の合計数である。バンドルは保持配列を
// independentMcpSelections から 1 回だけ持つ。全オプション付きのパッケージピン（settingsRevision）と
// パッケージごとの劣化（degradation）情報が加わると、合成した最悪ケースは上限を超え得るが、
// publish 時の容量ガードがその端のケースを fail-closed（安全側で失敗）で拒否する。実際に到達可能な
// コンテンツのみの形（実効 MCP リストが空）は上限内に収まり、これはバイト境界テストで固定されている。
//
// 【補足】このファイルの役割: マネージドセッションの拡張機能（extension）設定に関する
// ワイヤー形式の型定義と、外部入力を厳密に検証するパーサー群。
// - ManagedExtensionApplyCommand: 拡張の選択（ピン）や MCP サーバー変更を適用するコマンド
// - ManagedExtensionEffectiveBundle: 適用後の実効設定バンドル（パッケージビュー、MCP、Hook カタログ）
// - ManagedExtensionRuntimeControl: ランタイム（ワーカー）へ送る制御メッセージ（prepare/activate 等）
// 主な利用箇所: managed-config-install.ts、managed-child-operations.ts、
// packages/cli/src/serve/hosted-extension-session.ts、packages/cli/src/serve/managed-extension-runtime.ts、
// packages/cli/src/serve/hosted-workspace-broker.ts。
export const MAX_MCP_SELECTION_ENTRIES = 96;

// 【補足】拡張機能が提供するコマンドの実行制御メッセージ。操作許可（OperationGrant）を伴い、
// 内部的には read_file または shell ツールとして実行される。
export interface ManagedExtensionCommandControl {
  readonly kind: 'extension-command';
  readonly operationId: string;
  readonly action: 'execute' | 'status' | 'cancel';
  readonly grant: OperationGrant;
  readonly toolName: 'read_file' | 'shell';
  readonly input: Readonly<Record<string, unknown>>;
  readonly revision: number;
  readonly extensionId: string;
}

// 【補足】「ピン（pin）」は特定バージョンへの固定参照。拡張 ID・パッケージのリビジョン・
// パッケージ内容の SHA-256 ダイジェストで、どの版を使うかを一意に決める
// （Maven の groupId:artifactId:version + チェックサムのようなもの）。
// `settingsRevision?` の `?` は省略可能プロパティ（値が無い場合キー自体が存在しない）。
export interface ManagedExtensionPin {
  readonly extensionId: string;
  readonly packageRevision: number;
  readonly packageDigest: string;
  readonly settingsRevision?: number;
}

// 【補足】拡張選択の適用コマンド。expectedRevision は適用前に期待する設定リビジョンで、
// 楽観的排他制御（optimistic locking）に使われる【推測】。actorKey は操作者を表す 64 桁 hex の値。
export interface ManagedExtensionApplyCommand {
  readonly operationId: string;
  readonly actorKey: string;
  readonly expectedRevision: number;
  readonly extensions: readonly ManagedExtensionPin[];
  readonly mcpChange?: ManagedExtensionMcpChange;
}

// 【補足】MCP サーバー定義のピン。ManagedExtensionMcpSelection はそれに有効/無効/削除済みの状態を加えたもの。
// ManagedExtensionMcpChange は MCP サーバーへの 1 操作（追加・編集・削除・有効化・無効化・再読込・再起動）と、
// その操作後のサーバー選択一覧を表す。
export interface ManagedExtensionMcpPin {
  readonly serverId: string;
  readonly serverRevision: number;
  readonly definitionDigest: string;
}

export interface ManagedExtensionMcpSelection extends ManagedExtensionMcpPin {
  readonly state: 'enabled' | 'disabled' | 'removed';
}

export interface ManagedExtensionMcpChange {
  readonly action:
    | 'add'
    | 'edit'
    | 'remove'
    | 'enable'
    | 'disable'
    | 'reload'
    | 'restart';
  readonly serverId: string;
  readonly expectedRevision: number;
  readonly servers: readonly ManagedExtensionMcpSelection[];
}

// 【補足】実効バンドル内の 1 パッケージの見え方。assetRoot は `extension://<id>/` 形式の仮想ルート、
// contributionsRef は managed-extension-contributions.ts で publish した貢献物マニフェストへの参照。
// degradedComponents は MCP や Hook の一部機能が使えない（劣化した）状態でロードされたことを示す。
export interface ManagedExtensionPackageView {
  readonly pin: ManagedExtensionPin;
  readonly assetRoot: string;
  readonly contributionsRef: ManagedSessionDurableRef;
  readonly degradedComponents?: ReadonlyArray<'mcp' | 'hooks'>;
}

// 【補足】拡張設定を適用した結果の「実効設定バンドル」。base* は拡張パッケージを合成する前の
// 基本（base）の MCP サーバーと Hook カタログ、mcpServers / hookCatalog は合成後の実効値。
// executionMode はコマンド実行の隔離方式（Linux の cgroup か、開発用のプロセスグループ）【推測】。
export interface ManagedExtensionEffectiveBundle {
  readonly kind: 'managed-extension-config-bundle';
  readonly formatVersion: 1;
  readonly configRevision: number;
  readonly executionMode: 'linux-cgroup' | 'developer-process-group';
  readonly mcpRevision: number;
  readonly independentMcpSelections: readonly ManagedExtensionMcpSelection[];
  readonly mcpChange?: ManagedExtensionMcpChange;
  readonly baseMcpServers: readonly ManagedExtensionMcpPin[];
  readonly baseHookCatalog: ManagedHookCatalogPin | null;
  readonly packages: readonly ManagedExtensionPackageView[];
  readonly mcpServers: readonly ManagedExtensionMcpPin[];
  readonly hookCatalog: ManagedHookCatalogPin | null;
}

// 【補足】ランタイムが prepare（準備。【推測】パッケージの取得・検証・展開）を終えたパッケージと、その結果全体。
// 2 段階適用（prepare → activate）の 1 段目の応答として使われる。
export interface ManagedExtensionPreparedPackage {
  readonly pin: ManagedExtensionPin;
  readonly assetRoot: string;
  readonly contributions: ManagedPackageContributions;
  readonly degradedComponents?: ReadonlyArray<'mcp' | 'hooks'>;
}

export interface ManagedExtensionPrepareResult {
  readonly operationId: string;
  readonly state: 'prepared';
  readonly expectedRevision: number;
  readonly revision: number;
  readonly executionMode: 'linux-cgroup' | 'developer-process-group';
  readonly packages: readonly ManagedExtensionPreparedPackage[];
  readonly mcpServers: readonly ManagedExtensionMcpPin[];
  readonly hookCatalog: ManagedHookCatalogPin | null;
}

// 【補足】ランタイムへ送る拡張制御メッセージの判別可能ユニオン（kind で種類を区別）:
// - extension-prepare: パッケージ群を準備（まだ有効化しない）
// - extension-activate: 準備済みリビジョンを有効化
// - extension-status: 操作の状態問い合わせ
// - extension-reconcile: 記録上のリビジョンとランタイムの状態を一致させる
// - extension-asset-read / extension-asset-glob: パッケージ内アセットの読み取り・パターン検索
export type ManagedExtensionRuntimeControl =
  | {
      readonly kind: 'extension-prepare';
      readonly operationId: string;
      readonly command: ManagedExtensionApplyCommand;
      readonly expectedRevision: number;
      readonly extensions: readonly ManagedExtensionPin[];
      readonly baseMcpServers: readonly ManagedExtensionMcpPin[];
      readonly baseHookCatalog: ManagedHookCatalogPin | null;
    }
  | {
      readonly kind: 'extension-activate';
      readonly operationId: string;
      readonly expectedRevision: number;
      readonly revision: number;
    }
  | { readonly kind: 'extension-status'; readonly operationId: string }
  | {
      readonly kind: 'extension-reconcile';
      readonly operationId: string;
      readonly expectedRevision: number;
      readonly revision: number;
    }
  | {
      readonly kind: 'extension-asset-read';
      readonly operationId: string;
      readonly revision: number;
      readonly extensionId: string;
      readonly path: string;
    }
  | {
      readonly kind: 'extension-asset-glob';
      readonly operationId: string;
      readonly revision: number;
      readonly extensionId: string;
      readonly pattern: string;
    };

// 【補足】1 セッションで同時に選択できる拡張パッケージの最大数。
export const MANAGED_EXTENSION_MAX_PACKAGES = 32;

// 【補足】実効設定バンドルを厳密に検証して型付きの値に変換する。キー集合、kind / formatVersion、
// executionMode、各リビジョン、パッケージビュー（assetRoot が `extension://<id>/` と一致、
// contributionsRef の種類、劣化コンポーネント）、ID の重複、MCP / Hook のピンを検査する。
// 不正なら ManagedSessionRecordError を投げる。
export function parseManagedExtensionEffectiveBundle(
  value: unknown,
): ManagedExtensionEffectiveBundle {
  const bundle = object(value, 'effective extension configuration');
  keys(
    bundle,
    [
      'kind',
      'formatVersion',
      'configRevision',
      'executionMode',
      'mcpRevision',
      'independentMcpSelections',
      'baseMcpServers',
      'baseHookCatalog',
      'packages',
      'mcpServers',
      'hookCatalog',
    ],
    ['mcpChange'],
    'effective extension configuration',
  );
  if (
    bundle['kind'] !== 'managed-extension-config-bundle' ||
    bundle['formatVersion'] !== 1 ||
    !['linux-cgroup', 'developer-process-group'].includes(
      String(bundle['executionMode']),
    ) ||
    !revision(bundle['configRevision'], 0) ||
    !revision(bundle['mcpRevision'], 0) ||
    !Array.isArray(bundle['packages']) ||
    bundle['packages'].length > MANAGED_EXTENSION_MAX_PACKAGES
  )
    invalid('effective extension configuration');
  const packages = bundle['packages'].map(
    (value): ManagedExtensionPackageView => {
      const entry = object(value, 'package view');
      keys(
        entry,
        ['pin', 'assetRoot', 'contributionsRef'],
        ['degradedComponents'],
        'package view',
      );
      const pin = parseManagedExtensionPin(entry['pin']);
      if (entry['assetRoot'] !== `extension://${pin.extensionId}/`)
        invalid('package asset root');
      const contributionsRef = assertManagedSessionDurableRef(
        entry['contributionsRef'] as ManagedSessionJsonValue,
        'package contributions',
      );
      if (
        contributionsRef.kind !== 'managed-extension-contributions' ||
        contributionsRef.schemaVersion !== 1
      )
        invalid('package contributions');
      const degraded = degradedComponents(entry['degradedComponents']);
      return {
        pin,
        assetRoot: entry['assetRoot'] as string,
        contributionsRef,
        ...(degraded.length ? { degradedComponents: degraded } : {}),
      };
    },
  );
  if (
    new Set(packages.map((entry) => entry.pin.extensionId)).size !==
    packages.length
  )
    invalid('duplicate package view');
  return {
    kind: 'managed-extension-config-bundle',
    formatVersion: 1,
    configRevision: bundle['configRevision'] as number,
    executionMode: bundle[
      'executionMode'
    ] as ManagedExtensionEffectiveBundle['executionMode'],
    mcpRevision: bundle['mcpRevision'] as number,
    independentMcpSelections: mcpSelections(bundle['independentMcpSelections']),
    ...(bundle['mcpChange'] === undefined
      ? {}
      : { mcpChange: mcpChange(bundle['mcpChange']) }),
    baseMcpServers: mcpPins(bundle['baseMcpServers']),
    baseHookCatalog: hookPin(bundle['baseHookCatalog']),
    packages,
    mcpServers: mcpPins(bundle['mcpServers']),
    hookCatalog: hookPin(bundle['hookCatalog']),
  };
}

// 【補足】MCP ピン配列（最大 32 件）の検証。ID・リビジョン・ダイジェストの形式は拡張ピンと同じなので、
// フィールド名を読み替えて parseManagedExtensionPin() の検証を再利用している（hookPin も同様）。
function mcpPins(value: unknown): readonly ManagedExtensionMcpPin[] {
  if (!Array.isArray(value) || value.length > 32) invalid('MCP selection');
  const pins = value.map((value): ManagedExtensionMcpPin => {
    const pin = object(value, 'MCP pin');
    keys(
      pin,
      ['serverId', 'serverRevision', 'definitionDigest'],
      [],
      'MCP pin',
    );
    const identity = parseManagedExtensionPin({
      extensionId: pin['serverId'],
      packageRevision: pin['serverRevision'],
      packageDigest: pin['definitionDigest'],
    });
    return {
      serverId: identity.extensionId,
      serverRevision: identity.packageRevision,
      definitionDigest: identity.packageDigest,
    };
  });
  if (new Set(pins.map((pin) => pin.serverId)).size !== pins.length)
    invalid('duplicate MCP pin');
  return pins;
}

function hookPin(value: unknown): ManagedHookCatalogPin | null {
  if (value === null) return null;
  const pin = object(value, 'Hook catalog pin');
  keys(
    pin,
    ['catalogId', 'catalogRevision', 'definitionDigest'],
    [],
    'Hook catalog pin',
  );
  const identity = parseManagedExtensionPin({
    extensionId: pin['catalogId'],
    packageRevision: pin['catalogRevision'],
    packageDigest: pin['definitionDigest'],
  });
  return {
    catalogId: identity.extensionId,
    catalogRevision: identity.packageRevision,
    definitionDigest: identity.packageDigest,
  };
}

// 【補足】拡張ピン 1 件の検証: ID は英数字と `._:-` の 1〜128 文字、packageRevision は 1 以上、
// packageDigest は 64 桁の小文字 hex、settingsRevision は任意で 1 以上。結果は凍結して返す。
export function parseManagedExtensionPin(value: unknown): ManagedExtensionPin {
  const pin = object(value, 'extension pin');
  keys(
    pin,
    ['extensionId', 'packageRevision', 'packageDigest'],
    ['settingsRevision'],
    'extension pin',
  );
  if (
    typeof pin['extensionId'] !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(pin['extensionId']) ||
    !revision(pin['packageRevision'], 1) ||
    typeof pin['packageDigest'] !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(pin['packageDigest']) ||
    (pin['settingsRevision'] !== undefined &&
      !revision(pin['settingsRevision'], 1))
  )
    invalid('extension pin');
  return Object.freeze({
    extensionId: pin['extensionId'],
    packageRevision: pin['packageRevision'] as number,
    packageDigest: pin['packageDigest'],
    ...(pin['settingsRevision'] === undefined
      ? {}
      : { settingsRevision: pin['settingsRevision'] as number }),
  });
}

export function parseManagedExtensionPins(
  value: unknown,
): readonly ManagedExtensionPin[] {
  if (!Array.isArray(value) || value.length > MANAGED_EXTENSION_MAX_PACKAGES)
    invalid('extension selection');
  const pins = value.map(parseManagedExtensionPin);
  if (new Set(pins.map((pin) => pin.extensionId)).size !== pins.length)
    invalid('duplicate extension selection');
  return Object.freeze(pins);
}

// 【補足】適用コマンドの検証: operationId は UUID（v1〜v5）、actorKey は 64 桁 hex、
// expectedRevision は 0 以上かつ MAX_SAFE_INTEGER 未満（+1 した次のリビジョンが安全な整数に収まるように）。
export function parseManagedExtensionApplyCommand(
  value: unknown,
): ManagedExtensionApplyCommand {
  const command = object(value, 'extension apply command');
  keys(
    command,
    ['operationId', 'actorKey', 'expectedRevision', 'extensions'],
    ['mcpChange'],
    'extension apply command',
  );
  if (
    typeof command['operationId'] !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      command['operationId'],
    ) ||
    typeof command['actorKey'] !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(command['actorKey']) ||
    !revision(command['expectedRevision'], 0) ||
    command['expectedRevision'] === Number.MAX_SAFE_INTEGER
  )
    invalid('extension apply command');
  return Object.freeze({
    operationId: command['operationId'],
    actorKey: command['actorKey'],
    expectedRevision: command['expectedRevision'] as number,
    extensions: parseManagedExtensionPins(command['extensions']),
    ...(command['mcpChange'] === undefined
      ? {}
      : { mcpChange: mcpChange(command['mcpChange']) }),
  });
}

// 【補足】MCP 選択一覧の検証。全体は最大 96 件（削除済みの墓標を含む）、削除済みでないものは 32 件、
// 有効なものは 16 件まで。`const { state, ...pin } = candidate` は分割代入＋残余（rest）構文で、
// state 以外のプロパティを pin にまとめる。
function mcpSelections(
  value: unknown,
): readonly ManagedExtensionMcpSelection[] {
  if (!Array.isArray(value) || value.length > MAX_MCP_SELECTION_ENTRIES)
    invalid('MCP selection');
  const selected = value.map((value): ManagedExtensionMcpSelection => {
    const candidate = object(value, 'MCP selection');
    const { state, ...pin } = candidate;
    if (!['enabled', 'disabled', 'removed'].includes(String(state)))
      invalid('MCP state');
    return {
      ...mcpPins([pin])[0],
      state: state as ManagedExtensionMcpSelection['state'],
    };
  });
  if (
    new Set(selected.map((entry) => entry.serverId)).size !== selected.length ||
    selected.filter((entry) => entry.state !== 'removed').length > 32 ||
    selected.filter((entry) => entry.state === 'enabled').length > 16
  )
    invalid('MCP selection');
  return selected;
}

// 【補足】MCP 変更の検証。操作対象の serverId が変更後の servers 一覧に含まれていることも要求する。
function mcpChange(value: unknown): ManagedExtensionMcpChange {
  const change = object(value, 'MCP change');
  keys(
    change,
    ['action', 'serverId', 'expectedRevision', 'servers'],
    [],
    'MCP change',
  );
  if (
    ![
      'add',
      'edit',
      'remove',
      'enable',
      'disable',
      'reload',
      'restart',
    ].includes(String(change['action'])) ||
    typeof change['serverId'] !== 'string' ||
    !/^[A-Za-z0-9._:-]{1,128}$/u.test(change['serverId']) ||
    !revision(change['expectedRevision'], 0)
  )
    invalid('MCP change');
  const servers = mcpSelections(change['servers']);
  if (!servers.some((entry) => entry.serverId === change['serverId']))
    invalid('MCP change');
  return {
    action: change['action'] as ManagedExtensionMcpChange['action'],
    serverId: change['serverId'],
    expectedRevision: change['expectedRevision'] as number,
    servers,
  };
}

// 【補足】劣化コンポーネント一覧の検証。重複不可で 'mcp' / 'hooks' のみ。戻り値は入力順に関わらず
// 正規の順序（mcp → hooks）に並べ直すので、同じ集合なら常に同じ表現になる。
function degradedComponents(value: unknown): ReadonlyArray<'mcp' | 'hooks'> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 2) invalid('package degradation');
  const declared = new Set<unknown>(value);
  if (
    declared.size !== value.length ||
    [...declared].some(
      (component) => component !== 'mcp' && component !== 'hooks',
    )
  )
    invalid('package degradation');
  return (['mcp', 'hooks'] as const).filter((component) =>
    declared.has(component),
  );
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    invalid(label);
  return value as Record<string, unknown>;
}

// 【補足】必須キーがすべて存在し、必須・任意以外のキーが無いことを確認する（未知フィールドを拒否）。
function keys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[],
  label: string,
): void {
  if (
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some(
      (key) => !required.includes(key) && !optional.includes(key),
    )
  )
    invalid(label);
}

// 【補足】型ガード: 安全な整数で minimum 以上ならリビジョンとして有効。
function revision(value: unknown, minimum: number): value is number {
  return Number.isSafeInteger(value) && Number(value) >= minimum;
}

function invalid(label: string): never {
  throw new ManagedSessionRecordError(`Invalid Managed ${label}.`);
}
