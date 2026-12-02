// 【補足】このファイルの役割: マネージド拡張機能（extension）関連の型を、OpenAPI から自動生成された
// generated/managed-agent-api.ts のスキーマ型から別名として切り出し、あわせて実行時検証関数を提供する。
// managed-agent-provider.ts（API 定義）、managed-extension-install.ts（インストール処理）、
// java-managed-agent-provider.ts（応答検証）などから参照される。
import type { components } from './generated/managed-agent-api';

// 【補足】ピン（pin）: 拡張機能 ID・パッケージ revision・ダイジェスト（・設定 revision）の組で、
// セッションに適用する拡張機能の版を固定する。
export type ManagedExtensionPin =
  components['schemas']['ManagedExtensionPackagePin'];
export type ManagedExtensionManifest =
  components['schemas']['ManagedExtensionPackageManifest'];
export type ManagedExtensionCatalog =
  components['schemas']['ManagedExtensionPackageCatalog'];
export type ManagedExtensionPackageOperation =
  components['schemas']['ManagedExtensionPackageOperation'];
export type ManagedExtensionSettings =
  components['schemas']['ManagedExtensionPackageSettings'];
export type ManagedExtensionSnapshot =
  components['schemas']['ManagedExtensionManagementSnapshot'];
export type ManagedExtensionSelection =
  components['schemas']['ManagedExtensionApplySelection'];

export type ManagedExtensionImportMetadata =
  components['schemas']['ManagedExtensionImportMetadata'];
export type ManagedExtensionInspection =
  components['schemas']['ManagedExtensionPackageInspection'];
// 【補足】`T['settings'][number]` は配列型の要素型を取り出すインデックスアクセス型。
export type ManagedExtensionSettingDeclaration =
  ManagedExtensionInspection['settings'][number];
export type ManagedRuntimeSkillOwner =
  components['schemas']['ManagedRuntimeSkillOwner'];
export type ManagedRuntimeSkillCandidates =
  components['schemas']['ManagedRuntimeSkillCandidates'];
export type ManagedRuntimeSkillSnapshot =
  components['schemas']['ManagedRuntimeSkillSnapshot'];

// 【補足】ランタイム上のスキルを取り込む要求。スナップショットから表示用の inspection を除いたもの。
export type ManagedRuntimeSkillImport = Omit<
  ManagedRuntimeSkillSnapshot,
  'inspection'
>;

// 【補足】型ガード。最大 32 件、未知キー禁止、extensionId は `ext_` + UUID 形式で重複なし、
// packageRevision は 1 以上の安全な整数、packageDigest は 64 桁 16 進（SHA-256）、
// settingsRevision は任意だが指定時は 1 以上、をすべて満たすときだけ true。
export function isManagedExtensionPins(
  value: unknown,
): value is ManagedExtensionPin[] {
  if (!Array.isArray(value) || value.length > 32) return false;
  const ids = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const pin = item as Record<string, unknown>;
    if (
      Object.keys(pin).some(
        (key) =>
          ![
            'extensionId',
            'packageRevision',
            'packageDigest',
            'settingsRevision',
          ].includes(key),
      ) ||
      typeof pin['extensionId'] !== 'string' ||
      !/^ext_[a-f0-9-]{36}$/.test(pin['extensionId']) ||
      ids.has(pin['extensionId']) ||
      !Number.isSafeInteger(pin['packageRevision']) ||
      Number(pin['packageRevision']) < 1 ||
      typeof pin['packageDigest'] !== 'string' ||
      !/^[a-f0-9]{64}$/.test(pin['packageDigest']) ||
      (pin['settingsRevision'] !== undefined &&
        (!Number.isSafeInteger(pin['settingsRevision']) ||
          Number(pin['settingsRevision']) < 1))
    )
      return false;
    ids.add(pin['extensionId']);
  }
  return true;
}

// 【補足】サーバーから受け取った拡張機能構成スナップショットを検証し、不正なら例外を投げる。
// セッション ID の一致、revision、ピン配列（現在値と要求値）、進行中操作の ID 形式・状態・モードを確認する。
// 型注釈上は正しい型でも、実行時に壊れた応答が来る可能性に備えた防御的チェック。
export function requireExtensionSnapshot(
  value: ManagedExtensionSnapshot,
  sessionId: string,
): ManagedExtensionSnapshot {
  if (
    value.sessionId !== sessionId ||
    typeof value.supported !== 'boolean' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    !Array.isArray(value.extensions) ||
    !Array.isArray(value.requestedExtensions)
  )
    throw new Error('Invalid Managed extension snapshot');
  for (const pins of [value.extensions, value.requestedExtensions]) {
    if (!isManagedExtensionPins(pins))
      throw new Error('Invalid Managed extension selection');
  }
  if (
    value.operation &&
    (!/^[0-9a-f-]{36}$/i.test(value.operation.operationId) ||
      ![
        'preparing',
        'prepared',
        'committed',
        'active',
        'recovery_required',
        'failed',
      ].includes(value.operation.state) ||
      !['apply', 'recoverPrevious'].includes(value.operation.mode) ||
      !Number.isSafeInteger(value.operation.revision) ||
      value.operation.revision < 1)
  )
    throw new Error('Invalid Managed extension operation');
  return value;
}
