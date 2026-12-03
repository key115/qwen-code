/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 权限提示的产品内容：`title` / `description` / `details` 的计算（进程内会话自有一份）。
 *
 * 这些函数决定一次工具调用如何被解释成人可读的提示，字段集属于 SDK 消费方可见的
 * 对外契约。内容是产品事实而非帧构造：把内容投影成 `title` / `description` /
 * `permission_suggestions` / `blocked_path` 等 wire 字段归宿主。
 *
 * 日本語
 * 権限確認プロンプトのプロダクト上の内容: `title` / `description` / `details` の計算（インプロセスの
 * セッションが自前で 1 セット持つ）。
 *
 * これらの関数は、1 回のツール呼び出しを人が読める確認プロンプトとしてどう説明するかを決める。フィールドの
 * 集合は SDK 利用側から見える外部契約の一部である。内容はプロダクト上の事実であってフレームの組み立てではない:
 * 内容を `title` / `description` / `permission_suggestions` / `blocked_path` などの wire フィールドに
 * 写像するのはホストの責務。
 */

// 【補足】このファイルの役割:
// - 呼び出し元: 同じディレクトリの sessionPermissionChannel.ts（createThreadPermissionChannel() の present()）。
// - 確認詳細（details）の本体は core の buildConfirmationDetails()（ツールごとの差分表示やコマンド表示など）。
// - ここで作った title / description は can_use_tool 要求としてホスト（SDK の canUseTool コールバック等）に渡る。

import {
  buildConfirmationDetails,
  presentationOptionsForPrompt,
  breakerConfirmationDetails,
  EXIT_PLAN_MODE_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  resolveCurrentPlanPath,
  type AgentLoopContext,
  type AnyDeclarativeTool,
  type AskPrompt,
  type Config,
  type SerializableConfirmationDetails,
} from '@qwen-code/core';

import { homedir } from 'node:os';

// 【補足】ツール定義の型を、toolRegistry.getTool() の戻り値型から逆算して取り出す（ReturnType / NonNullable は
// TS 組み込みのユーティリティ型）。core 側の型名に直接依存せずに済む。
export type CanUseToolDefinition = NonNullable<
  ReturnType<AgentLoopContext['toolRegistry']['getTool']>
>;

// 【補足】details に title 文字列があればそれを、無ければ空文字を返す（呼び出し側で `|| undefined` に変換）。
export function getCanUseToolTitle(
  details: SerializableConfirmationDetails | undefined,
): string {
  return details && typeof details.title === 'string' ? details.title : '';
}

// 【補足】プロンプトの説明文を決める優先順位:
// 1. plan モード終了（exit_plan_mode）ならプランファイルのパスを示す固定文
// 2. ツール入力に description 引数があればそれ（例: シェルコマンドの説明）
// 3. read_file ならホームを `~` に縮めたファイルパス
// 4. どれも無ければツール定義の description
export function getCanUseToolDescription(
  details: SerializableConfirmationDetails | undefined,
  toolDef: CanUseToolDefinition | undefined,
  toolInput: Record<string, unknown>,
  toolName: string,
): string {
  if (
    details &&
    details.type === EXIT_PLAN_MODE_TOOL_NAME &&
    typeof details.planPath === 'string'
  ) {
    return `Exiting plan mode via ${details.planPath}`;
  }

  const desc = toolInput['description'];
  if (desc && typeof desc === 'string' && desc.length > 0) {
    return desc;
  }

  const filePath = toolInput['file_path'];
  if (
    toolName === READ_FILE_TOOL_NAME &&
    filePath &&
    typeof filePath === 'string' &&
    filePath.length > 0
  ) {
    return formatHomeRelativePath(filePath);
  }

  return toolDef?.description ?? '';
}

// 【補足】ホームディレクトリ配下のパスを `~/...` 形式に縮める（表示用。ユーザー名などを短く見せる）。
function formatHomeRelativePath(filePath: string): string {
  const home = homedir();
  if (!home) {
    return filePath;
  }
  if (filePath === home) {
    return '~';
  }
  return filePath.startsWith(`${home}/`)
    ? `~/${filePath.slice(home.length + 1)}`
    : filePath;
}

/**
 * 提示随问题一起带出的富载荷：放在这里而不是挂在 prompt 上，因为要多少细节是
 * 通道的决定，且构造需要工具实例，prompt 不带它。
 *
 * 日本語
 * 確認プロンプトと一緒に送るリッチなペイロード（details）を作る。prompt に持たせずここに置くのは、
 * どこまで詳細を付けるかはチャネル側が決めることであり、また構築にはツールのインスタンスが必要だが
 * prompt はそれを持っていないからである。
 *
 * 【補足】auto モードのサーキットブレーカー（自動判定の分類器が人の確認を要求したとき）由来の ask なら、
 * 専用の details（core の breakerConfirmationDetails()）を優先して返す。
 * ツール定義が見つからなければ undefined。構築中の例外は握りつぶして undefined を返す。
 */
export async function buildCanUseToolPromptDetails(
  config: Config,
  prompt: AskPrompt,
  toolDef: AnyDeclarativeTool | undefined,
): Promise<SerializableConfirmationDetails | undefined> {
  const breaker = breakerConfirmationDetails(prompt.reason);
  if (breaker) {
    return breaker;
  }
  if (!toolDef) {
    return undefined;
  }
  try {
    return await buildConfirmationDetails(
      toolDef,
      prompt.input,
      prompt.reason.message,
      toolDef.name === EXIT_PLAN_MODE_TOOL_NAME
        ? resolveCurrentPlanPath(config)
        : undefined,
      config.getTargetDir?.(),
      undefined,
      presentationOptionsForPrompt(prompt),
    );
  } catch {
    // 构造不出载荷不能阻止我们发问。
    // ペイロードを作れなかったとしても、確認の問い合わせ自体を止めてはならない。
    return undefined;
  }
}
