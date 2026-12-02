/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import yargs, { type CommandModule } from 'yargs';
import { managedDingtalkCommand } from './managed-dingtalk.js';
import { managedEmailCommand } from './managed-email.js';
import { managedGithubCommand } from './managed-github.js';
import { managedWecomCommand } from './managed-wecom.js';
import type { ManagedChannelArgs } from './managed-channel-command.js';

// 【補足】このファイルの役割: マネージドチャネル用の 4 つの隠しサブコマンド（managed-dingtalk / managed-email /
// managed-github / managed-wecom）が共有する yargs の引数定義（managed-channel-command.ts のビルダー）を、
// 実際に yargs でパースして検証するテスト。これらのコマンドは利用者が直接打つものではなく、
// マネージドエージェントサーバー（制御プレーン）がチャネルワーカーとして起動するためのもの。

// #17173 R1-4: the consolidated builder owns the option contract of the
// managed commands, but the handler-level suites pass a hand-built argv and
// never exercise it. Drive the real builder through yargs so a dropped
// demandOption, default, or the hidden-from-help flag reds a case.
// #17173 R1-4。
// 統合したビルダーが管理用コマンドのオプションの仕様を定めるが、ハンドラーのテストは手作りの argv を渡すので検証できていない。
// 実際のビルダーを yargs で実行し、demandOption、既定値、ヘルプに出さない指定を外せばケースが失敗するようにする。

// 【補足】CommandModule<入力 argv 型, パース後 argv 型> というジェネリクス。4 コマンドを同じ型で扱うための別名。
type ManagedCommand = CommandModule<unknown, ManagedChannelArgs>;

const cases: Array<[string, ManagedCommand]> = [
  ['managed-dingtalk', managedDingtalkCommand],
  ['managed-email', managedEmailCommand],
  ['managed-github', managedGithubCommand],
  ['managed-wecom', managedWecomCommand],
];

// 【補足】必須オプションとその値の組。.flat() で ['--control-plane', 'http://…', '--tenant', …] の argv にする。
const requiredPairs: Array<[string, string]> = [
  ['--control-plane', 'http://127.0.0.1:4181'],
  ['--tenant', 'tenant-1'],
  ['--actor', 'owner'],
  ['--workspace', 'ws-1'],
];

// 【補足】ハンドラーを空関数に差し替えたコマンドを yargs に登録し、引数をパースして argv を返す。
// strict() で未知のオプションを拒否し、exitProcess(false) で検証エラー時に process.exit せず例外にする
// （テストプロセスが終了しないようにするため）。
function parse(cmd: ManagedCommand, args: string[]): Record<string, unknown> {
  return yargs(args)
    .command({ ...cmd, handler: () => {} })
    .demandCommand(1)
    .strict()
    .exitProcess(false)
    .parse() as Record<string, unknown>;
}

describe('managed channel command argument surface', () => {
  // 【補足】コマンドごとに同じ検証を動的に生成する（for ループ内で it を呼ぶとケースが展開される）:
  //   - describe: false でヘルプ一覧に表示されない
  //   - --cwd-relative の既定は '.'、--cwd の既定はプロセスのカレントディレクトリ
  //   - --channel-id は任意
  //   - 必須オプションを 1 つでも欠くとパースが例外になる
  for (const [name, cmd] of cases) {
    it(`${name} stays hidden from help`, () => {
      expect(cmd.describe).toBe(false);
    });

    it(`${name} defaults --cwd-relative and --cwd`, () => {
      const argv = parse(cmd, [name, 'chan', ...requiredPairs.flat()]);
      expect(argv['cwd-relative']).toBe('.');
      expect(argv['cwd']).toBe(process.cwd());
    });

    it(`${name} leaves --channel-id optional`, () => {
      const argv = parse(cmd, [name, 'chan', ...requiredPairs.flat()]);
      expect(argv['channel-id']).toBeUndefined();
    });

    for (const [flag] of requiredPairs) {
      it(`${name} demands ${flag}`, () => {
        const args = requiredPairs
          .filter(([candidate]) => candidate !== flag)
          .flat();
        expect(() => parse(cmd, [name, 'chan', ...args])).toThrow();
      });
    }
  }
});
