/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { permissionRulesFromStartup } from './startup-rules.js';

// 【補足】このファイルの役割: startup-rules.ts の permissionRulesFromStartup() の単体テスト。
// この関数は起動時の CLI フラグ（--tools / --allowed-tools など）や設定から、セッション開始時点の
// 権限ルール（allow/deny を出所別に分けた PermissionRules）を組み立てる。
// 本番では packages/harness/core/src/config/config.ts から呼ばれる。
// ここでは「--tools で指定しなかったツールが deny に入るか」「カンマ区切りの値が分割されるか」を確認する。

describe('permissionRulesFromStartup', () => {
  // A headless run started with an empty `--tools` used to keep exactly these
  // two, and spent its turn messaging other sessions with them.
  //
  // 日本語
  // 以前は、空の `--tools` で起動したヘッドレス実行でもこの 2 つ（SendMessage / ListAgents）だけが
  // 残ってしまい、そのターンを他セッションへのメッセージ送信に費やしていた。
  // 【補足】回帰テスト。coreTools: [] は「組み込みツールを全部拒否」の意味なので、メッセージ系ツールも
  // deny.cliArg（CLI 引数由来の deny ルール）に含まれる必要がある。
  it('denies the messaging tools when --tools leaves them out', () => {
    const deny = permissionRulesFromStartup({ coreTools: [] }).deny.cliArg;
    expect(deny).toEqual(expect.arrayContaining(['SendMessage', 'ListAgents']));
  });

  // 【補足】--tools に名前を挙げたツールは deny されず、挙げなかった方だけ deny されることを確認する。
  it('keeps a messaging tool that --tools names', () => {
    const deny = permissionRulesFromStartup({ coreTools: ['SendMessage'] }).deny
      .cliArg;
    expect(deny).not.toContain('SendMessage');
    expect(deny).toContain('ListAgents');
  });

  // 【補足】`--allowed-tools Write,Edit` のように 1 つの値にカンマ区切りで書かれた場合も、
  // 個別の allow ルール（引数指定なしの「素の」ツール名ルール）に分割されることを確認する。
  it('splits a comma-separated --allowed-tools value into bare allow rules', () => {
    const allow = permissionRulesFromStartup({
      allowedTools: ['Write,Edit'],
    }).allow.cliArg;
    expect(allow).toEqual(['Write', 'Edit']);
  });
});
