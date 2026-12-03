/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../../utils/runLogger.js';
import type { PermissionMode } from '../manager/decision/index.js';

// 【補足】このファイルの役割: セッション起動時の権限モードを 1 か所で決める。
// 入力は --permission-mode フラグ、settings.general.defaultPermissionMode、埋め込み用途の明示モード、
// フォルダの信頼状態、disableYoloMode 設定。
// 呼び出し元: packages/harness/core/src/config/config.ts（Config 初期化時）。
// 優先順位: explicitMode > フラグ > 設定。その後 disableYoloMode と「未信頼フォルダなら default に降格」を適用する。

const BYPASS_PERMISSIONS_DISABLED_MESSAGE =
  'Bypass permissions mode is disabled by settings. Falling back to "default".';

export interface StartupPermissionModeInput {
  /** --permission-mode 原始值；别名与大小写变体在这里归一。 （--permission-mode の生の値。別名や表記ゆれはここで正規化する） */
  readonly flagMode?: string;
  /** settings.general.defaultPermissionMode 原始值。 （settings.general.defaultPermissionMode の生の値） */
  readonly settingsMode?: string;
  /** 已显式决策的嵌入模式；带它时不再解析 flag/settings。 （埋め込み利用時などに明示的に決定済みのモード。指定された場合はフラグ/設定を解析しない） */
  readonly explicitMode?: PermissionMode;
  readonly trustedFolder: boolean;
  readonly disableYoloMode: boolean;
}

export interface StartupPermissionModeDecision {
  readonly mode: PermissionMode;
  /** 用户在信任降级前请求的模式；目录受信任后用它恢复。 （信頼不足で降格される前にユーザーが要求したモード。フォルダが信頼された後にこれで復元する） */
  readonly requestedMode: PermissionMode;
}

// 【補足】文字列を PermissionMode に変換する。modes.ts の parsePermissionMode() と違い、
// 大文字小文字の揺れは吸収しない（列挙した綴りのみ受け付ける）。未知なら undefined。
function normalize(raw: string): PermissionMode | undefined {
  switch (raw) {
    case 'bypass_permissions':
    case 'bypassPermissions':
    case 'yolo':
      return 'yolo';
    case 'accept_edits':
    case 'acceptEdits':
      return 'acceptEdits';
    case 'dontAsk':
    case 'dont_ask':
      return 'dontAsk';
    case 'default':
      return 'default';
    case 'auto':
      return 'auto';
    default:
      return undefined;
  }
}

/**
 * 会话启动模式的全部决策：flag/settings 来源、disableYolo 回退与不可信目录降级。
 * 创建会话权限时只依赖这里的结果。
 *
 * 日本語
 * セッション起動時モードの決定処理をすべてここで行う: フラグ/設定のどちらを採用するか、
 * disableYolo によるフォールバック、未信頼フォルダでの降格。
 * セッションの権限を作るときはこの結果だけに依存する。
 * 【補足】処理手順:
 *   1. explicitMode があればそれを使う（Yolo が禁止されていれば例外）
 *   2. なければフラグ → 設定の順で値を取り正規化。不正値はフラグなら例外、設定なら警告して default
 *   3. Yolo が禁止されていれば警告して default、許可されていれば「全自動承認」の警告を出す
 *   4. requestedMode として記録した後、未信頼フォルダなら default に降格
 * 例: フラグ 'yolo'・未信頼フォルダ → { mode: 'default', requestedMode: 'yolo' }
 */
export function resolveStartupPermissionMode(
  input: StartupPermissionModeInput,
): StartupPermissionModeDecision {
  let mode: PermissionMode = 'default';

  if (input.explicitMode !== undefined) {
    mode = input.explicitMode;
    if (input.disableYoloMode && mode === 'yolo') {
      throw new Error(BYPASS_PERMISSIONS_DISABLED_MESSAGE);
    }
  } else {
    const raw = input.flagMode || input.settingsMode;
    if (raw) {
      const normalized = normalize(raw);
      if (normalized === undefined) {
        if (input.flagMode) {
          throw new Error(
            'Invalid permission mode: ' +
              raw +
              '. Valid values are: default, accept_edits, bypass_permissions, dont_ask, auto',
          );
        }
        runLogger.warn(
          'Invalid default permission mode "' + raw + '" in settings. Falling back to "default".',
        );
        mode = 'default';
      } else {
        mode = normalized;
      }
    }

    if (input.disableYoloMode && mode === 'yolo') {
      runLogger.warn(
        'Bypass permissions mode is disabled by settings. Falling back to "default".',
      );
      mode = 'default';
    } else if (mode === 'yolo') {
      runLogger.warn(
        'Bypass permissions mode is enabled. All tool calls will be automatically approved.',
      );
    }
  }

  const requestedMode = mode;
  if (!input.trustedFolder && mode !== 'default') {
    runLogger.warn(
      'Permission mode overridden to "default" because the current folder is not trusted.',
    );
    mode = 'default';
  }

  return { mode, requestedMode };
}
