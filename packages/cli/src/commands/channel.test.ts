/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import yargs from 'yargs';
import { channelCommand } from './channel.js';

// 【補足】このファイルの役割: packages/cli/src/commands/channel.ts の channelCommand が
// managed-dingtalk / managed-email / managed-github / managed-wecom の 4 サブコマンドを
// yargs のコマンドツリーへ実際に登録していることを検証するテスト。
// 各サブコマンドの共通引数（--control-plane など）は channel/managed-channel-command.ts で
// demandOption（必須オプション）として宣言されている。必須フラグを渡さずに解析すると、
// 登録済みなら「Missing required argument: control-plane ...」のようなエラーになるため、
// エラー文に 'control-plane' が含まれるかどうかで登録の有無を判定する。

// #17173 R2-10: the managed subcommands are registered on the channel command
// tree, but no test drove that registration — dropping a .command() line left
// every suite green. Parse the real tree with missing required flags: a
// registered subcommand fails on its own demandOption contract, while an
// unregistered one falls through to the parent's demandCommand verdict and
// never mentions the subcommand's flags.
// #17173 R2-10。
// 管理用サブコマンドを channel のコマンドツリーに登録する経路にテストがなく、.command() を1行外しても全テストが通っていた。
// 必須フラグを省いた引数を実際のツリーで解析する。
// 登録済みなら自身の demandOption で失敗し、未登録なら親の demandCommand まで進みサブコマンドのフラグがエラーに出ない。

// 【補足】`qwen channel <subcommand> chan` を本物の channelCommand で解析し、yargs の検証エラー文を返す。
// exitProcess(false) で検証失敗時に process.exit させず、fail() コールバックでエラー文を捕まえる。
// parseAsync() は Promise を返すので await し、fail 内で投げた例外は下の catch で握りつぶす。
async function registrationFailure(subcommand: string): Promise<string> {
  let failure = '';
  try {
    await yargs(['channel', subcommand, 'chan'])
      .command(channelCommand)
      .exitProcess(false)
      .fail((msg: string) => {
        failure = msg;
        // A capturing fail that does not throw would let yargs continue into
        // the handler; stop the parse at the validation verdict.
        // エラーを記録するだけで例外を出さなければ、yargs がそのままハンドラーに進んでしまう。
        // 検証結果が出たところで解析を止める。
        throw new Error(msg);
      })
      .parseAsync();
  } catch {
    // The captured verdict is the assertion target.
    // 記録した検証結果をアサーションで比較する。
  }
  return failure;
}

// 【補足】4 つの it はすべて同じ形: 各 managed-* サブコマンドの解析エラーに 'control-plane'
// （そのサブコマンド固有の必須フラグ名）が含まれること＝登録されていることを確認する。
// channel.ts の .command(managedXxxCommand) を 1 行でも消すと対応する it が失敗する。
describe('channel command registration (#17173 R2-10)', () => {
  it('registers managed-dingtalk with its required-flag contract', async () => {
    expect(await registrationFailure('managed-dingtalk')).toContain(
      'control-plane',
    );
  });

  it('registers managed-email with its required-flag contract', async () => {
    expect(await registrationFailure('managed-email')).toContain(
      'control-plane',
    );
  });

  it('registers managed-github with its required-flag contract', async () => {
    expect(await registrationFailure('managed-github')).toContain(
      'control-plane',
    );
  });

  it('registers managed-wecom with its required-flag contract', async () => {
    expect(await registrationFailure('managed-wecom')).toContain(
      'control-plane',
    );
  });
});
