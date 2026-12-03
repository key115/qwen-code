/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Wire-level permission types.
 *
 * The SDK-side `CanUseTool` callback and its `CanUseToolOptions` (which
 * carry an `AbortSignal`) live in the SDK package, not here.
 *
 * 日本語
 * ワイヤーレベルの権限（permission）関連の型。
 * SDK 側の `CanUseTool` コールバックと、その `CanUseToolOptions`（中断シグナル `AbortSignal` を持つ）は
 * ここではなく SDK パッケージにある。
 *
 * 【補足】ツール実行の許可制御に使うデータ型:
 * - PermissionMode: セッション全体の権限モード（default=都度確認、acceptEdits=編集は自動許可、
 *   bypassPermissions / yolo=確認なしで全許可、plan=計画のみで実行しない、など）
 * - PermissionBehavior: 個々の判定結果（allow=許可 / deny=拒否 / ask=ユーザーに確認）
 * - PermissionUpdate: 「ルールを追加/置換/削除」「モード変更」「作業ディレクトリ追加/削除」といった
 *   権限設定の変更指示。destination でどこ（ユーザー設定・プロジェクト設定・セッション限り等）に保存するかを示す
 * - PermissionResult: SDK の canUseTool コールバックが返す判定。allow なら引数の書き換え（updatedInput）も可能、
 *   deny なら message で理由を返し、interrupt=true で処理全体を中断できる
 */
export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'yolo' | 'plan' | 'dontAsk' | 'auto';
export type PermissionBehavior = 'allow' | 'deny' | 'ask';
export type PermissionDecisionClassification = 'user_temporary' | 'user_permanent' | 'user_reject';
export type PermissionUpdateDestination = 'userSettings' | 'projectSettings' | 'localSettings' | 'session' | 'cliArg';
export type PermissionRuleValue = {
    toolName: string;
    ruleContent?: string;
};
export type PermissionUpdate = {
    type: 'addRules';
    rules: PermissionRuleValue[];
    behavior: PermissionBehavior;
    destination: PermissionUpdateDestination;
} | {
    type: 'replaceRules';
    rules: PermissionRuleValue[];
    behavior: PermissionBehavior;
    destination: PermissionUpdateDestination;
} | {
    type: 'removeRules';
    rules: PermissionRuleValue[];
    behavior: PermissionBehavior;
    destination: PermissionUpdateDestination;
} | {
    type: 'setMode';
    mode: PermissionMode;
    destination: PermissionUpdateDestination;
} | {
    type: 'addDirectories';
    directories: string[];
    destination: PermissionUpdateDestination;
} | {
    type: 'removeDirectories';
    directories: string[];
    destination: PermissionUpdateDestination;
};
export type PermissionResult = {
    behavior: 'allow';
    updatedInput?: Record<string, unknown>;
    updatedPermissions?: PermissionUpdate[];
    toolUseID?: string;
    decisionClassification?: PermissionDecisionClassification;
} | {
    behavior: 'deny';
    message: string;
    interrupt?: boolean;
    toolUseID?: string;
    decisionClassification?: PermissionDecisionClassification;
};