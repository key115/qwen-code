/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Extension } from '@qwen-code/qwen-code-core';
import { redactUrlCredentials } from '@qwen-code/qwen-code-core/extension/redaction.js';
import type {
  ServeExtensionCapabilities,
  ServeExtensionEntry,
  ServeExtensionSummary,
} from '@qwen-code/acp-bridge/status';

// 【補足】このファイルの役割: コアの拡張機能（Extension）オブジェクトを、デーモンの REST API で
// 返す公開用の形（ServeExtensionSummary / ServeExtensionEntry）へ変換する純粋関数群。
// 主な利用元: packages/cli/src/serve/routes/workspace-extensions-controller.ts（拡張一覧・
// インストール結果・イベント通知の整形）。workspace-extensions.ts は controller が再エクスポートした
// redactExtensionDisplaySource を使う。
// 秘匿情報（URL 中の認証情報、クエリ文字列に含まれ得るトークン等）を外部へ出さないことが重要な責務。

// 【補足】表示用にインストール元（source）文字列から秘匿情報を取り除く。
//   1. redactUrlCredentials で `https://user:token@host` の認証情報部分と
//      アップロード識別子（upload:v1:<id>:）を伏せる
//   2. `upload:` で始まるもの、Windows の絶対パス（例: C:\ や D:/）はそのまま返す
//      （new URL() に渡すと "C:" がスキームと誤解釈されるため）
//   3. URL として解釈できればクエリ（?...）とフラグメント（#...）を除去する
//   4. URL でなければ（ローカルパス等）1 の結果をそのまま返す
export const redactExtensionDisplaySource = (source: string): string => {
  const redacted = redactUrlCredentials(source);
  if (redacted.startsWith('upload:')) return redacted;
  if (/^[A-Za-z]:[\\/]/.test(redacted)) return redacted;
  try {
    const url = new URL(redacted);
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return redacted;
  }
};

// 【補足】拡張の概要（一覧表示用）を作る。`...(cond ? { key: value } : {})` は「条件が真のときだけ
// プロパティを追加する」スプレッドのイディオムで、値が無い項目を undefined ではなくキーごと省く。
// installMetadata.type === 'snapshot'（一回限りのスナップショット導入）の場合:
//   - source は表示しない、credentialPersistence は 'one_time'、updateState は 'not updatable'
// installMetadata がない（手動配置など）場合も更新不可扱い。それ以外は更新可否が未確認なので 'unknown'。
// `as const` はリテラル型（'one_time'）として扱わせ、string に広がらないようにするため。
export function toExtensionSummary(ext: Extension): ServeExtensionSummary {
  return {
    kind: 'extension',
    id: ext.id,
    name: ext.name,
    ...(ext.displayName ? { displayName: ext.displayName } : {}),
    ...(ext.config.description ? { description: ext.config.description } : {}),
    version: ext.version,
    isActive: ext.isActive,
    path: ext.path,
    ...(ext.installMetadata?.source && ext.installMetadata.type !== 'snapshot'
      ? {
          source: redactExtensionDisplaySource(ext.installMetadata.source),
        }
      : {}),
    ...(ext.installMetadata?.type
      ? { installType: ext.installMetadata.type }
      : {}),
    ...(ext.installMetadata?.originSource
      ? { originSource: ext.installMetadata.originSource }
      : {}),
    ...(ext.installMetadata?.ref ? { ref: ext.installMetadata.ref } : {}),
    ...(ext.installMetadata?.autoUpdate !== undefined
      ? { autoUpdate: ext.installMetadata.autoUpdate }
      : {}),
    ...(ext.installMetadata?.type === 'snapshot'
      ? { credentialPersistence: 'one_time' as const }
      : ext.installMetadata?.credentialPersistence === 'stored'
        ? { credentialPersistence: 'stored' as const }
        : {}),
    updateState:
      ext.installMetadata?.type === 'snapshot'
        ? 'not updatable'
        : ext.installMetadata
          ? 'unknown'
          : 'not updatable',
  };
}

// 【補足】概要に加えて、拡張が提供する機能の件数（capabilities）と名前一覧（details）を含む
// 詳細エントリを作る。MCP サーバー、スキル、サブエージェント、フック、スラッシュコマンド、
// コンテキストファイル、チャネル、設定項目の数を数える。hooks はイベント名 → 定義配列の
// マップなので、reduce で全イベントの定義数を合計している。`?.` と `??` で未定義を 0 / [] に寄せる。
export function toExtensionEntry(ext: Extension): ServeExtensionEntry {
  const capabilities: ServeExtensionCapabilities = {
    mcpServerCount: ext.mcpServers ? Object.keys(ext.mcpServers).length : 0,
    skillCount: ext.skills?.length ?? 0,
    agentCount: ext.agents?.length ?? 0,
    hookCount: ext.hooks
      ? Object.values(ext.hooks).reduce(
          (sum, defs) => sum + (defs?.length ?? 0),
          0,
        )
      : 0,
    commandCount: ext.commands?.length ?? 0,
    contextFileCount: ext.contextFiles.length,
    channelCount: ext.channels ? Object.keys(ext.channels).length : 0,
    hasSettings: (ext.settings?.length ?? 0) > 0,
  };
  return {
    ...toExtensionSummary(ext),
    capabilities,
    details: {
      mcpServers: ext.mcpServers ? Object.keys(ext.mcpServers) : [],
      commands: ext.commands ?? [],
      skills: ext.skills?.map((skill) => skill.name) ?? [],
      agents: ext.agents?.map((agent) => agent.name) ?? [],
      contextFiles: ext.contextFiles,
      settings: ext.resolvedSettings?.map((setting) => setting.name) ?? [],
    },
  };
}
