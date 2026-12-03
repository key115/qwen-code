/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import { getVersion } from '@qwen-code/core';
import { CLI_TAGLINE } from '../../brand.js';
import { CommandKind, type SlashCommand } from './types.js';
import { AboutBox } from '../components/AboutBox.js';

// 【補足】このファイルの役割: スラッシュコマンド /about の定義。CLI バージョン・OS・
// 使用中のモデル名を AboutBox ダイアログで表示する。組み込みコマンドとして
// services/BuiltinCommandLoader.ts で登録される。
// SlashCommand は「名前・説明・action（実行時の処理）」を持つオブジェクトで、
// action の戻り値の type によって UI 側の扱い（メッセージ表示・ダイアログ表示など）が変わる。
export const aboutCommand: SlashCommand = {
  name: 'about',
  description: 'Show version info',
  kind: CommandKind.BUILT_IN,
  // 【補足】autoExecute: 補完候補で Enter を押すと即実行する。
  // isSafeConcurrent: モデル応答のストリーミング中でも実行してよい（会話状態に影響しないため）。
  autoExecute: true,
  isSafeConcurrent: true,
  action: async (context) => {
    const osVersion = process.platform;
    // 【補足】agentContext はまだ初期化されていない可能性があるため `?.` で安全に参照し、
    // 取れなければ 'Unknown' を表示する（`||` は空文字も 'Unknown' に置き換える）。
    const modelVersion =
      context.services.agentContext?.config.getModel() || 'Unknown';
    const cliVersion = await getVersion();

    // 【補足】custom_dialog を返すと、UI がこの React 要素をダイアログとして表示する。
    // 閉じるときは context.ui.removeComponent() で表示を取り除く。
    return {
      type: 'custom_dialog',
      component: (
        <AboutBox
          cliVersion={cliVersion}
          osVersion={osVersion}
          modelVersion={modelVersion}
          tagline={CLI_TAGLINE}
          onClose={() => context.ui.removeComponent()}
        />
      ),
    };
  },
};
