/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール実行時にユーザー承認をどこまで求めるかを表す「承認モード」の定義。
// config.ts（Config.getApprovalMode/setApprovalMode）、ツールスケジューラー、CLI の Shift+Tab 切り替えなど
// 広範囲から参照される。
//   - PLAN:      計画モード。読み取り系のみで、変更系ツールは実行しない
//   - DEFAULT:   変更系ツールの実行前に毎回承認を求める
//   - AUTO_EDIT: ファイル編集は自動承認、それ以外（シェル等）は承認を求める
//   - AUTO:      LLM 分類器（classifier）が安全な操作を自動承認し、危険な操作をブロックする
//                （config.ts の説明文と permissions/autoMode.ts を参照）
//   - YOLO:      すべて自動承認（確認なし）
// 【補足】TS の文字列 enum は、Java の enum と違い実行時には単なるオブジェクト（キー → 文字列値）になる。

export enum ApprovalMode {
  PLAN = 'plan',
  DEFAULT = 'default',
  AUTO_EDIT = 'auto-edit',
  AUTO = 'auto',
  YOLO = 'yolo',
}

// 【補足】テンプレートリテラル型で enum の値を文字列リテラルのユニオン型
// （'plan' | 'default' | 'auto-edit' | 'auto' | 'yolo'）に変換する。
// 設定ファイルや SDK など、enum を import せず生の文字列で扱う箇所の型として使う。
export type ApprovalModeValue = `${ApprovalMode}`;

// 【補足】全モードの値の配列（入力値の検証や選択肢の列挙に使う）。
export const APPROVAL_MODES = Object.values(ApprovalMode);
