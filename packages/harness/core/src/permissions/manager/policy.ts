/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 企業/組織ポリシー（管理者が強制する設定）を、配布経路に依存しない
// 形で表すスナップショット型と、ポリシーで無効化されたモードを要求したときの例外を定義する。
// cli 側の thread-session（sessionInitializeSnapshot.ts / sessionBroadcast.ts）や
// useLocalTuiSessionOrchestrator.ts から使われる。

/** 企业/组织策略在会话判定里的中性快照，不绑定具体下发通道。 （企業/組織ポリシーをセッション判定で使うための中立的なスナップショット。特定の配布経路には縛られない） */
// 【補足】disabledModes: 使用禁止の権限モード名（例: 'yolo'）。disabledModeMessages: モード名ごとの
// ユーザー向け説明文。rules: 管理者が強制する deny/ask ルール文字列（例: 'Bash(rm *)'）。
export interface PermissionPolicySnapshot {
  readonly disabledModes: string[];
  readonly disabledModeMessages?: Readonly<
    Record<string, string | undefined>
  >;
  readonly rules?: {
    readonly deny: readonly string[];
    readonly ask: readonly string[];
  };
}

/** 会话请求的模式被企业策略禁用。 （セッションが要求したモードが企業ポリシーで無効化されている） */
// 【補足】呼び出し側（threadSession.ts など）は instanceof でこの例外を判別し、
// モード切り替えを拒否した旨をユーザーに表示する。
export class PermissionModeUnavailableError extends Error {
  override name = 'PermissionModeUnavailableError';
  /** wire 错误码保持既有值，host 按它分流处理。 （通信上のエラーコードは既存の値を維持する。ホスト側はこのコードで処理を分岐する） */
  readonly code = 'GLOBAL_PERMISSION_MODE_DISABLED';
}
