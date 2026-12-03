/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 装配选项、单次调用覆盖、ask handler 契约。
// 三条核心语义：pin vs overlay（见 CheckPermissionOptions）、
// fail-closed（无 askHandler 时 ask 一律拒绝）、TExtra 四条约定（见 tool-check.ts）。
//
// 日本語
// 組み立て時のオプション、1 回の呼び出し用の上書き、ask ハンドラーの契約。
// 3 つの中核となる意味: pin（固定）と overlay（重ね合わせ）の違い（CheckPermissionOptions 参照）、
// fail-closed（askHandler がなければ ask はすべて拒否）、TExtra の 4 つの取り決め（tool-check.ts 参照）。
//
// 【補足】このファイルの役割: 権限マネージャーの生成オプション（PermissionOptions）と、check() 呼び出しごとの
// 上書き（CheckPermissionOptions）、ユーザー確認を担う AskHandler 関数の型を定義する。
// AskHandler の実装は permissions/ask-handler/ask-handler.ts の createAskHandler が作る。

import type {
  PermissionMode,
  PermissionRules,
  PreToolUseHookVerdict,
  ToolCheckResult,
} from './decision.js';
import type { ToolPermissionChecker } from './tool-check.js';

// 模块只存这些值并递给回调，除 rulesForTool 外不做任何推导。
// モジュールはこれらの値を保持してコールバックに渡すだけで、rulesForTool 以外の推論は一切しない。
// 【補足】toolCheckerMap: ツール名 → そのツール専用の権限チェッカー（Read なら読み取りパスの判定、など）。
export interface PermissionOptions<TReason = unknown> {
  permissionMode: PermissionMode;
  rules: PermissionRules;
  cwd: string;
  additionalDirectories: string[];
  // 宿主注入的旧工具名别名表。
  // ホストが注入する旧ツール名の別名表。
  toolNameAliases?: Record<string, string>;
  toolCheckerMap: Map<string, ToolPermissionChecker<TReason>>;
  askHandler?: AskHandler<TReason>;
}

/**
 * 单次调用覆盖，逐字段叠在对象状态上，只对本次调用生效：
 * - 给了的字段钉住（pin）：后续 setter 改动不影响本次调用。
 * - 没给的字段跟随对象状态：ask 挂起期间被改动会触发自检重跑，结果经
 *   handler 的 onToolCheckResult 送达。
 *
 * rules 与 additionalRules 的唯一区别是是否钉住：rules 整体替换即钉住；
 * additionalRules 叠加不钉住，弹窗期间的规则编辑仍会触发重查。给了 rules
 * 时 additionalRules 被忽略。
 *
 * 日本語
 * 1 回の呼び出し用の上書き。フィールドごとにオブジェクトの状態の上に重ね、この呼び出しにだけ効く:
 * - 指定したフィールドは固定（pin）される: 後で setter で変更されても、この呼び出しには影響しない。
 * - 指定しないフィールドはオブジェクトの状態に追従する: ask の保留中に変更されると自己チェックが再実行され、
 *   結果はハンドラーの onToolCheckResult に届けられる。
 *
 * rules と additionalRules の唯一の違いは固定するかどうか: rules は丸ごと置き換え＝固定。
 * additionalRules は重ねるだけで固定しないので、ダイアログ表示中のルール編集は引き続き再チェックを引き起こす。
 * rules を指定した場合 additionalRules は無視される。
 */
export interface CheckPermissionOptions<TReason = unknown> {
  permissionMode?: PermissionMode;
  rules?: PermissionRules;
  additionalRules?: PermissionRules;
  cwd?: string;
  additionalDirectories?: string[];
  askHandler?: AskHandler<TReason>;
  // 进 checkPermission 前宿主 PreToolUse hook 已给出的裁决。给了就钉住，整个
  // 调用（含重跑）原样透传给 checker；组件只透传，优先级编排是宿主的事。
  // checkPermission に入る前にホストの PreToolUse フックが出した裁定。指定されれば固定され、呼び出し全体
  // （再実行を含む）でそのままチェッカーに渡される。コンポーネントは渡すだけで、優先順位の組み立てはホストの責務。
  preToolUseHookVerdict?: PreToolUseHookVerdict;
}

/**
 * 每次判定恰好调用一次；后续重跑结果经 ctx.onToolCheckResult 送达，handler
 * 可在任一结果上落定或继续等。无 handler 时 ask 一律拒绝（fail-closed）。
 *
 * 日本語
 * 判定 1 回につきちょうど 1 回呼ばれる。その後の再実行結果は ctx.onToolCheckResult で届けられ、ハンドラーは
 * どの結果でも決着させるか、待ち続けるかを選べる。ハンドラーがなければ ask はすべて拒否（fail-closed）。
 */
export type AskHandler<
  TReason = unknown,
  TExtra = unknown,
  TSuggestion = unknown,
> = (
  ctx: AskHandleContext<TReason, TExtra, TSuggestion>,
) => Promise<AskHandleResult>;

// 弹窗内容全部来自 toolCheckResult（reason/suggestions/extra），模块不包装。
// ダイアログの内容はすべて toolCheckResult（reason/suggestions/extra）から来ており、モジュールは包装しない。
export interface AskHandleContext<TReason, TExtra, TSuggestion> {
  readonly toolUseId: string;
  readonly agentId?: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly toolCheckResult: ToolCheckResult<TReason, TExtra, TSuggestion>;
  // 重跑结果投递通道；handler 自行决定含义（allow→批准、deny→拒绝、ask→刷新）。
  // 再実行結果の配送チャネル。意味はハンドラーが自分で決める（allow→承認、deny→拒否、ask→描き直し）。
  // 【補足】リスナー関数を登録し、戻り値の関数を呼ぶと登録解除される（購読/解除のよくあるパターン）。
  readonly onToolCheckResult: (
    listener: (result: ToolCheckResult<TReason, TExtra, TSuggestion>) => void,
  ) => () => void;
}

// 落定结果。范围、反馈、署名都是宿主的业务，这里只保留最小必要信息。
// 決着の結果。スコープ、フィードバック、帰属はすべてホストの業務で、ここでは最小限の情報だけを持つ。
export type AskHandleResult =
  | {
      kind: 'approved';
      // 批准者改过参数则以改后的执行。模块会对这份输入重跑自检，
      // 堵住「批准时改参绕过规则」的后门。省略表示按原样执行。
      // 承認者が引数を変更した場合は、変更後の内容で実行する。モジュールはこの入力で自己チェックを再実行し、
      // 「承認時に引数を変えてルールをすり抜ける」抜け道を塞ぐ。省略すれば元のまま実行する。
      input?: Record<string, unknown>;
    }
  | {
      kind: 'rejected';
      // 拒绝理由携带在 decision.denialMessage 上；如何并入模型上下文是宿主的事。
      // 拒否理由は decision.denialMessage に載せられる。モデルのコンテキストにどう組み込むかはホストの責務。
      reason?: string;
    }
  | { kind: 'aborted' };
