/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCapabilities,
  DaemonClient,
  DaemonSettingUpdateResult,
  DaemonWorkspaceCapability,
  DaemonWorkspaceSettingsStatus,
  DaemonWorkspaceVoiceStatus,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: 音声入力の送信先（どのワークスペースのどの API ルートを使うか）を決め、
// そのルートに合わせて音声状態・設定の取得や更新を行う。
// デーモンはマルチワークスペース対応で、ルートが 2 種類ある:
//   - legacy-primary      … 従来のプライマリワークスペース用 `/voice/stream` 等（古いデーモンも対応）
//   - workspace-qualified … `/workspaces/<id か cwd>/voice/stream` のようにワークスペースを明示するルート
// 主な呼び出し元: voice/VoiceButton.tsx、voice/use-voice-workspace-settings.ts、
// components/LocalFilesControl.tsx、App.tsx。
// 判定できない・曖昧・信頼されていないワークスペースでは undefined を返し、プライマリへ誤って
// フォールバックしない（別ワークスペースの音声が別の場所に送られる事故を防ぐ）。

// 【補足】デーモンの capabilities.features に現れる機能フラグ名。
const PRIMARY_VOICE_FEATURE = 'voice_transcribe';
const QUALIFIED_VOICE_FEATURE = 'workspace_qualified_voice';
export const QUALIFIED_CORE_FEATURE = 'workspace_qualified_rest_core';
export const WORKSPACE_SETTINGS_FEATURE = 'workspace_settings';

// 【補足】これらのどれかを持つデーモンは「マルチワークスペース対応の新しいデーモン」とみなす。
const MODERN_WORKSPACE_FEATURES = new Set([
  'dynamic_workspace_registration',
  'persistent_workspace_registration',
  'scratch_workspace_registration',
  'workspace_display_name',
  'workspace_runtime_removal',
]);

// 【補足】送信先の共通部分。workspaceKey はワークスペースを一意に表すキー、ownerKey はそれに
// セッション ID（無ければ 'draft'）を加えたキーで、状態のキャッシュや競合判定に使う。
interface VoiceTargetBase {
  cwd?: string;
  workspaceKey: string;
  ownerKey: string;
  sessionId?: string;
}

// 【補足】route をタグにした判別可能ユニオン（discriminated union）。`target.route === 'workspace-qualified'`
// で分岐すると、その中では selector や必須の cwd が使える型に自動で絞り込まれる
// （Java のシールドクラス + パターンマッチに近い）。
export type VoiceWorkspaceTarget =
  | (VoiceTargetBase & {
      route: 'legacy-primary';
      streamPath: 'voice/stream';
    })
  | (VoiceTargetBase & {
      route: 'workspace-qualified';
      cwd: string;
      selector: {
        kind: 'id' | 'cwd';
        value: string;
      };
      streamPath: string;
    });

export interface VoiceStatusRevision {
  user: number;
  workspace: number;
}

export interface ResolveVoiceWorkspaceTargetOptions {
  capabilities: DaemonCapabilities | undefined;
  intendedCwd: string | undefined;
  sessionId?: string;
  /**
   * Pass App's merged list when a locked workspace has been registered before
   * the next capabilities snapshot arrives.
   *
   * 日本語
   * 固定（ロック）されたワークスペースが、次の capabilities スナップショットが届く前に登録された場合に、
   * App 側でマージ済みの一覧を渡す。
   * 【補足】省略時は capabilities.workspaces を使う。
   */
  workspaces?: readonly DaemonWorkspaceCapability[];
}

// 【補足】ownerKey/sessionId を付ける前の中間形。withOwner() で VoiceWorkspaceTarget に仕上げる。
type VoiceTargetWithoutOwner =
  | {
      route: 'legacy-primary';
      cwd?: string;
      workspaceKey: string;
      streamPath: 'voice/stream';
    }
  | {
      route: 'workspace-qualified';
      cwd: string;
      workspaceKey: string;
      selector: {
        kind: 'id' | 'cwd';
        value: string;
      };
      streamPath: string;
    };

// 【補足】配列を JSON 文字列にして複合キーにする（区切り文字の衝突が起きない簡便な方法）。
function key(parts: readonly unknown[]): string {
  return JSON.stringify(parts);
}

function hasModernWorkspaceFeature(features: readonly string[]): boolean {
  return features.some(
    (feature) =>
      MODERN_WORKSPACE_FEATURES.has(feature) ||
      feature.startsWith('multi_workspace_') ||
      feature.startsWith('workspace_qualified_'),
  );
}

function withOwner(
  target: VoiceTargetWithoutOwner,
  sessionId: string | undefined,
): VoiceWorkspaceTarget {
  return {
    ...target,
    ...(sessionId ? { sessionId } : {}),
    ownerKey: key([
      target.workspaceKey,
      sessionId ? ['session', sessionId] : ['draft'],
    ]),
  } as VoiceWorkspaceTarget;
}

function legacyTarget(
  cwd: string | undefined,
  sessionId: string | undefined,
): VoiceWorkspaceTarget {
  return withOwner(
    {
      route: 'legacy-primary',
      ...(cwd ? { cwd } : {}),
      workspaceKey: key(['legacy-primary', cwd ?? null]),
      streamPath: 'voice/stream',
    },
    sessionId,
  );
}

// 【補足】音声入力の送信先を決める中心関数。決められなければ undefined（＝音声入力不可）。
//   1. capabilities 未取得なら undefined。
//   2. 対象 cwd = intendedCwd。無ければ、セッション未選択（下書き）時のみプライマリの cwd。
//   3. ワークスペース一覧がある（新しいデーモン）場合:
//      - cwd が一致するものがちょうど 1 つでなければ undefined（曖昧さを避ける）。
//      - kind === 'live'（Live Voice 用）なら対象外。
//      - プライマリなら legacy-primary ルート。
//      - 未信頼（trusted でない）なら undefined（信頼境界を越えて音声を送らない）。
//      - それ以外は workspace-qualified。ID が空でなく一意なら ID で、そうでなければ cwd で指定する。
//   4. 一覧が無いが workspaceCwd がある（単一ワークスペースのデーモン）: cwd が一致するときだけ legacy。
//   5. 何の情報も無い古いデーモンで、特定の cwd を要求していなければ legacy（cwd 無し）。
//   6. それ以外は undefined。
export function resolveVoiceWorkspaceTarget({
  capabilities,
  intendedCwd,
  sessionId,
  workspaces,
}: ResolveVoiceWorkspaceTargetOptions): VoiceWorkspaceTarget | undefined {
  if (!capabilities) return undefined;

  const registered = workspaces ?? capabilities.workspaces;
  const primaryCwd =
    registered?.find((workspace) => workspace.primary)?.cwd ??
    capabilities.workspaceCwd;
  const cwd = intendedCwd ?? (sessionId ? undefined : primaryCwd);

  if (registered) {
    if (!cwd) return undefined;
    const matches = registered.filter((workspace) => workspace.cwd === cwd);
    if (matches.length !== 1) return undefined;
    const workspace = matches[0];
    if (workspace.kind === 'live') return undefined;
    if (workspace.primary) return legacyTarget(workspace.cwd, sessionId);
    if (!workspace.trusted) return undefined;

    const usableId = workspace.id.trim() ? workspace.id : undefined;
    const idIsUnique =
      usableId !== undefined &&
      registered.filter((entry) => entry.id === usableId).length === 1;
    const selector = idIsUnique
      ? ({ kind: 'id', value: usableId } as const)
      : ({ kind: 'cwd', value: workspace.cwd } as const);
    const workspaceKey = key([
      'workspace-qualified',
      selector.kind,
      selector.value,
      workspace.cwd,
    ]);
    return withOwner(
      {
        route: 'workspace-qualified',
        cwd: workspace.cwd,
        workspaceKey,
        selector,
        streamPath: `workspaces/${encodeURIComponent(selector.value)}/voice/stream`,
      },
      sessionId,
    );
  }

  if (capabilities.workspaceCwd) {
    if (cwd !== capabilities.workspaceCwd) return undefined;
    return legacyTarget(capabilities.workspaceCwd, sessionId);
  }

  if (!intendedCwd && !hasModernWorkspaceFeature(capabilities.features)) {
    return legacyTarget(undefined, sessionId);
  }

  return undefined;
}

// 【補足】送信先のルートに対応する音声機能フラグをデーモンが広告しているか（音声ボタンを出すかどうか）。
export function supportsVoiceCapture(
  target: VoiceWorkspaceTarget | undefined,
  features: readonly string[],
): boolean {
  if (!target) return false;
  return features.includes(
    target.route === 'legacy-primary'
      ? PRIMARY_VOICE_FEATURE
      : QUALIFIED_VOICE_FEATURE,
  );
}

// 【補足】音声モデル設定の読み書きができるか。workspace-qualified ではワークスペース単位の
// REST・設定 API もすべて揃っている必要がある。
export function supportsVoiceModelSettings(
  target: VoiceWorkspaceTarget | undefined,
  features: readonly string[],
): boolean {
  if (!target) return false;
  if (target.route === 'legacy-primary') return true;
  return [
    QUALIFIED_VOICE_FEATURE,
    QUALIFIED_CORE_FEATURE,
    WORKSPACE_SETTINGS_FEATURE,
  ].every((feature) => features.includes(feature));
}

// 【補足】workspace-qualified の送信先に対応する、ワークスペース限定の API クライアントを返す
// （selector が id なら workspaceById、cwd なら workspaceByCwd）。legacy-primary なら undefined。
export function qualifiedWorkspaceClient(
  client: DaemonClient,
  target: VoiceWorkspaceTarget,
) {
  if (target.route !== 'workspace-qualified') return undefined;
  return target.selector.kind === 'id'
    ? client.workspaceById(target.selector.value)
    : client.workspaceByCwd(target.selector.value);
}

// 【補足】音声機能の状態をルートに応じて取得する。返ってきた workspaceCwd が対象と違えば例外にして、
// 別ワークスペースの状態を誤って表示しないようにする。
// `qualifiedWorkspaceClient(...)!` の `!` は、route 判定済みなので undefined ではないという非 null アサーション。
export async function loadVoiceStatus(
  client: DaemonClient,
  target: VoiceWorkspaceTarget,
): Promise<DaemonWorkspaceVoiceStatus> {
  const status =
    target.route === 'legacy-primary'
      ? await client.workspaceVoice()
      : await qualifiedWorkspaceClient(client, target)!.workspaceVoice();
  if (target.cwd && status.workspaceCwd !== target.cwd) {
    throw new Error(
      'Voice status workspace does not match the selected target.',
    );
  }
  return status;
}

// 【補足】ワークスペース設定（voiceModel を含む）をルートに応じて取得する。
// use-voice-workspace-settings.ts から呼ばれる。
export async function loadVoiceSettings(
  client: DaemonClient,
  target: VoiceWorkspaceTarget,
): Promise<DaemonWorkspaceSettingsStatus> {
  return target.route === 'legacy-primary'
    ? await client.workspaceSettings()
    : await qualifiedWorkspaceClient(client, target)!.workspaceSettings();
}

// 【補足】voiceModel 設定を保存する。scope は 'workspace'（ワークスペース設定）か 'user'（ユーザー全体）。
// workspace-qualified かつワークスペース範囲のときだけ限定クライアントを使い、ユーザー範囲や
// legacy-primary では通常のクライアントで保存する（ユーザー設定はワークスペースに依存しないため）。
export async function setVoiceModelSetting(
  client: DaemonClient,
  target: VoiceWorkspaceTarget,
  scope: 'workspace' | 'user',
  value: string,
): Promise<DaemonSettingUpdateResult> {
  if (target.route === 'workspace-qualified' && scope === 'workspace') {
    return await qualifiedWorkspaceClient(client, target)!.setWorkspaceSetting(
      'workspace',
      'voiceModel',
      value,
    );
  }
  return await client.setWorkspaceSetting(scope, 'voiceModel', value);
}
