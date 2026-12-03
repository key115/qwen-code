/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from '../mcp/mcpServerConfig.js';

// 【補足】このファイルの役割: 「管理対象リソース（managed resources）」= 組織・企業管理者
// などの外部ソースから配布されるスキル（skill）や MCP サーバーを表す型と、その有効/無効判定の
// ヘルパー。実データは製品側の ManagedResourcesProvider 実装が供給する
// （packages/harness/cli/src/config/config.ts、packages/harness/cli/src/startup/rootCommandHandler.ts
// などで受け渡される）。core 側（packages/harness/core/src/config/config.ts）はこのインターフェース越しに
// 読み込むだけで、取得元（サーバー・ファイル等）は知らない。

// 【補足】リソースごとの管理ポリシー。
// - userVisible: ユーザーに見せるか（false なら一覧に出ない隠しリソース）
// - userCanDisable: ユーザーが無効化できるか
// - disabled: ユーザーが無効化している状態か（userCanDisable のときのみ意味を持つ）
export interface ManagedResourcePolicy {
  readonly userVisible: boolean;
  readonly userCanDisable: boolean;
  readonly disabled: boolean;
}

export interface ManagedSkillResource extends ManagedResourcePolicy {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string;
  readonly filePath: string;
  readonly sourceId: string;
}

// 【補足】管理対象の MCP サーバー。name は実際に登録される名前、originalName は配布元での
// 元の名前。【推測】ユーザー設定の同名サーバーと衝突した場合などに name が originalName から
// 変更される（いわゆる shadow 関係）。
export interface ManagedMcpResource extends ManagedResourcePolicy {
  readonly id: string;
  readonly name: string;
  readonly originalName: string;
  readonly displayName: string;
  readonly sourceId: string;
  readonly config: MCPServerConfig;
  readonly rootsDir?: string;
}

// 【補足】製品側が実装する、管理対象リソースの供給インターフェース。
// - getIdentityGeneration?: 認証主体などの「世代」を表す値。変われば再読み込みの目安になる【推測】
// - subscribeMcpChanges?: MCP 構成の変更通知を購読する。戻り値は購読解除関数
// - readSkills / readMcpServers: 現在のリソース一覧を非同期（Promise）で取得
// - setSkillEnabled / setMcpServerEnabled: ユーザーによる有効/無効の切り替えを永続化
// メソッド名の後の `?` はオプショナルメソッド（実装しなくてもよい）を表し、Java の
// default メソッドが無い状態に近い。呼び出し側は `provider.getIdentityGeneration?.()` のように存在確認して呼ぶ。
export interface ManagedResourcesProvider {
  getIdentityGeneration?(): string | undefined;
  subscribeMcpChanges?(listener: () => void): () => void;
  readSkills(): Promise<readonly ManagedSkillResource[]>;
  readMcpServers(): Promise<readonly ManagedMcpResource[]>;
  setSkillEnabled(
    resource: ManagedSkillResource,
    enabled: boolean,
  ): Promise<void>;
  setMcpServerEnabled(
    resource: ManagedMcpResource,
    enabled: boolean,
  ): Promise<void>;
}

// 【補足】ユーザーが操作できない（ロックされた）リソースかを判定する。
// 非表示、または無効化不可なら「ロック」= 管理者の指定どおり強制適用される。
// `Pick<T, 'a' | 'b'>` は T から指定プロパティだけを抜き出した型（必要最小限の引数にするため）。
export function isManagedResourceLocked(
  resource: Pick<ManagedResourcePolicy, 'userVisible' | 'userCanDisable'>,
): boolean {
  return !resource.userVisible || !resource.userCanDisable;
}

// 【補足】管理対象 MCP サーバーを実際に有効とみなすかの判定:
// 1. サーバー設定自体（config.disabled）が無効なら常に無効
// 2. ロックされたリソースはユーザーの disabled を無視して有効
// 3. それ以外はユーザーが無効化していなければ有効
export function isManagedMcpEnabled(resource: ManagedMcpResource): boolean {
  return (
    !resource.config.disabled &&
    (isManagedResourceLocked(resource) || !resource.disabled)
  );
}

export type ManagedMcpRefreshTarget = Pick<
  ManagedMcpResource,
  'sourceId' | 'name' | 'originalName'
>;

/** Include both sides of a shadow relation, including withdrawn resources. （shadow 関係の両側の名前を、配布を取り下げられたリソースも含めて対象に加える） */
// 【補足】MCP サーバーの再接続（refresh）が必要な名前の集合を求める。
// 引数 names（変更があった名前）から出発し、before（変更前）と after（変更後）の全リソースを見て、
// name か originalName のどちらかが集合に含まれていれば、もう片方の名前も集合に加える。
// 追加が無くなるまで繰り返す（推移閉包 = transitive closure）。
// 例: names=['a']、リソース {name:'a', originalName:'b'} と {name:'b-2', originalName:'b'} があれば、
// 結果は {'a','b','b-2'}。before を含めるのは、取り下げられた（after に無い）リソースの名前も
// 切断・再接続の対象にするため。
// 呼び出し元: packages/harness/core/src/config/config.ts、
// packages/harness/cli/src/thread-manager/mcp/admin/enterprise.ts。
export function managedMcpRefreshNames(
  before: readonly ManagedMcpResource[],
  after: readonly ManagedMcpResource[],
  names: readonly string[],
): Set<string> {
  const affected = new Set(names);
  const resources = [...before, ...after];
  let changed = true;
  while (changed) {
    changed = false;
    for (const resource of resources) {
      if (!affected.has(resource.name) && !affected.has(resource.originalName))
        continue;
      for (const name of [resource.name, resource.originalName]) {
        if (!affected.has(name)) {
          affected.add(name);
          changed = true;
        }
      }
    }
  }
  return affected;
}
