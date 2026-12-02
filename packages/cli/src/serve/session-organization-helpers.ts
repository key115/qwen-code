/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core の SessionOrganizationService（セッションのグループ分け・
// 整理情報をワークスペース単位で永続化するサービス）を、qwen serve 用の警告出力付きで
// 生成するファクトリ。
// 呼び出し元: routes/session.ts（セッショングループ API）、acp-http/dispatch.ts、
// server/session-list.ts、create-sub-session.ts など。

import { SessionOrganizationService } from '@qwen-code/qwen-code-core';
import { writeStderrLine } from '../utils/stdioHelpers.js';

// 【補足】第 2 引数のコールバックはサービス内部の警告（読み込み失敗など）を受け取り、
// `qwen serve: session-org:` という接頭辞付きで標準エラー出力に書く。
// 呼び出しごとに新しいインスタンスを作る（状態はファイル側にあるため使い捨てでよい）【推測】。
export function createSessionOrganizationService(
  workspaceCwd: string,
): SessionOrganizationService {
  return new SessionOrganizationService(workspaceCwd, (message) => {
    writeStderrLine(`qwen serve: session-org: ${message}`);
  });
}
