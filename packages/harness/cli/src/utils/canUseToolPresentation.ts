/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  REPEATED_TOOL_CALL_PERMISSION_KIND,
  ToolConfirmationOutcome,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';
import { getConfirmationOptions } from '../ui/components/messages/confirmationOptions.js';

// 【補足】このファイルの役割: ツール実行の許可確認（「このコマンドを実行してよいか？」）を、
// SDK/ヘッドレス（stream-json などで外部クライアントとやり取りするモード）の can_use_tool
// リクエストに載せる選択肢の形へ変換する。TUI の確認ダイアログと同じ選択肢の定義
// （ui/components/messages/confirmationOptions.ts の getConfirmationOptions()）を再利用することで、
// TUI と SDK で許可ポリシーがずれないようにしている。
// 主な呼び出し元: thread-manager/thread-session/host/sessionPermissionChannel.ts。

// 【補足】SDK クライアントに提示する 1 つの選択肢。outcome は「1 回だけ許可 / セッション中許可 /
// 永続的に許可（設定に保存）/ キャンセル」のいずれか。allowed はクライアントが許可系か拒否系かを
// 簡単に判別するためのフラグ。

export interface CanUseToolPermissionOption {
  outcome:
    | ToolConfirmationOutcome.ProceedOnce
    | ToolConfirmationOutcome.ProceedSession
    | ToolConfirmationOutcome.ProceedPersist
    | ToolConfirmationOutcome.Cancel;
  name: string;
  allowed: boolean;
}

// 【補足】`?:` の付いたフィールドは省略可能。permission_kind は「同じツール呼び出しの繰り返し」を
// 検出した特別な確認のときだけ付く。`typeof X` は定数 X のリテラル型（その値そのもの）を型として使う書き方。
export interface CanUseToolPresentation {
  permission_kind?: typeof REPEATED_TOOL_CALL_PERMISSION_KIND;
  options?: CanUseToolPermissionOption[];
}

// 【補足】ヘッドレス経由で選べる結果の許可リスト。これ以外（エディターで修正、フィードバック入力など）は除外される。
const HEADLESS_CONFIRMATION_OUTCOMES = new Set<ToolConfirmationOutcome>([
  ToolConfirmationOutcome.ProceedOnce,
  ToolConfirmationOutcome.ProceedSession,
  ToolConfirmationOutcome.ProceedPersist,
  ToolConfirmationOutcome.Cancel,
]);

/**
 * Project the existing confirmation policy onto the SDK/headless wire.
 *
 * TUI-only actions such as entering feedback, opening an editor, or viewing a
 * workflow script are deliberately excluded because a remote client cannot
 * perform those local UI actions.
 */
// 既存の確認方針を、SDK やヘッドレスで使う通信形式に変換する。
// フィードバックの入力、エディターの起動、ワークフロースクリプトの閲覧など、
// ローカル画面に依存する TUI 専用操作はリモートクライアントで
// 実行できないため除く。
// 【補足】persistable=false（設定への永続保存ができない状況）では「1 回だけ許可」と「キャンセル」に限定する。
// 処理の流れ:
//  1. 確認詳細 details が無い場合: 永続可なら空（クライアントの既定 UI に任せる）、不可なら最小の 2 択を返す。
//  2. details がある場合: TUI と同じ選択肢一覧を取り、ヘッドレスで扱えるものだけに絞って SDK 形式に変換する。
//  3. 繰り返し呼び出し確認なら permission_kind を付け、選択肢が 0 件なら options 自体を省く。
// filter のコールバックの戻り値型 `option is ...` は型ガードで、以降の map で option.value が
// 4 種の outcome に絞り込まれた型として扱える。
export function getCanUseToolPresentation(
  details: SerializableConfirmationDetails | undefined,
  persistable = true,
): CanUseToolPresentation {
  if (!details) {
    return persistable ? {} : {
      options: [
        { outcome: ToolConfirmationOutcome.ProceedOnce, name: 'Allow once', allowed: true },
        { outcome: ToolConfirmationOutcome.Cancel, name: 'No', allowed: false },
      ],
    };
  }

  const options = getConfirmationOptions(details)
    .filter(
      (option): option is typeof option & { value: CanUseToolPermissionOption['outcome'] } =>
        HEADLESS_CONFIRMATION_OUTCOMES.has(option.value) &&
        (persistable || option.value === ToolConfirmationOutcome.ProceedOnce || option.value === ToolConfirmationOutcome.Cancel),
    )
    .map(
      (option): CanUseToolPermissionOption => ({
        outcome: option.value,
        name: option.label,
        allowed: option.value !== ToolConfirmationOutcome.Cancel,
      }),
    );

  return {
    ...(details.type === REPEATED_TOOL_CALL_PERMISSION_KIND
      ? { permission_kind: REPEATED_TOOL_CALL_PERMISSION_KIND }
      : {}),
    ...(options.length > 0 ? { options } : {}),
  };
}
