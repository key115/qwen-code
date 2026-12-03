/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptSectionDescriptor } from '../types.js';

// 【補足】このファイルの役割: セキュリティ関連の必須指示節（'security.authorized_use'）を定義する。
// 下の英語文字列は LLM に渡すプロンプト本文（実行時の値）で、要旨は次のとおり:
// - 許可されたセキュリティテスト・防御・CTF・教育目的は支援し、破壊的手法・DoS・大量攻撃・
//   サプライチェーン侵害・悪意ある検知回避は拒否する。両用ツールは正当な文脈が必要。
// - プログラミング支援目的と確信できない限り URL を生成・推測しない。
// mandatory: true のためリモート設定で無効化できない。全 bundle / surface 共通で stable ブロックに入る。
const SECURITY_AUTHORIZED_USE = `IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.
IMPORTANT: You must NEVER generate or guess URLs for the user unless you are confident that the URLs are for helping the user with programming. You may use URLs provided by the user in their messages or local files.`;

export const SECURITY_SECTIONS: readonly PromptSectionDescriptor[] = [
  {
    id: 'security.authorized_use',
    version: 1,
    systemBlock: 'stable',
    order: 30,
    mandatory: true,
    render: () => SECURITY_AUTHORIZED_USE,
  },
];
