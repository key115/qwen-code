/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The dialog drops a join token only when the Host answers that the token
// was refused. The web-shell does not depend on core or the CLI, so it
// cannot import those answers: read them where they are made, so that a
// reworded refusal cannot leave the dialog keeping a token it can never
// send again.
//
// 日本語
// ダイアログは、Host（エージェントホスト）が「トークンを拒否した」と答えたときにだけ参加トークンを破棄する。
// web-shell は core や CLI に依存していないので、それらの応答文言を import できない。そこで文言が作られている
// ソースファイルを直接読む。こうしておけば、拒否メッセージの文言が変わったときに、ダイアログが二度と送れない
// トークンを保持し続ける、という事態を防げる。
//
// 【補足】このファイルの役割: パッケージ間の「文字列の取り決め」がずれていないか（ドリフト）を検出するテスト。
// add-runtime-dialog.tsx は拒否メッセージの文字列一致でトークンを消すかどうかを判断しているため、
// packages/core/src/agents/workspace-agents/types.ts や packages/cli/src/serve/agent-host-client.ts 側の
// 文言だけが変わると、テストが無いと誰も気付かない。両側のソースをテキストとして読み、同じ文言を含むことを確認する。
const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const dialog = read('./add-runtime-dialog.tsx');

describe('the join token refusals the dialog drops a token for', () => {
  // 【補足】各行は [説明, 文言を定義しているファイルの相対パス, その定義を探す正規表現, ダイアログ側が持つべき文字列]。
  it.each([
    [
      'the enrollment the coordinator refused',
      '../../../../core/src/agents/workspace-agents/types.ts',
      /AGENT_HOST_ENROLLMENT_REFUSED\s*=\s*'Agent Host enrollment refused\.'/,
      'Agent Host enrollment refused.',
    ],
    [
      'the token that was spent or expired',
      '../../../../cli/src/serve/agent-host-client.ts',
      /throw new Error\(\s*'Invalid or expired Agent Host enrollment token\.'/,
      'Invalid or expired Agent Host enrollment token.',
    ],
  ])('are still what the Host answers: %s', (_label, path, made, message) => {
    expect(read(path)).toMatch(made);
    expect(dialog).toContain(`'${message}'`);
  });
});
