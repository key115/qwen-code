/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント（subagent）の定義ファイル（.qwen-home/agents/*.md の frontmatter）に
// 書いたローカルなフック（hooks）が、そのサブエージェント自身のツール呼び出しにだけ適用され、
// 親エージェントや並行して動く兄弟サブエージェントには漏れないこと（フックの「所有者（owner）」の分離）を検証する統合テスト。
// グローバル設定（.qwen-home/settings.json）のフックは全員に適用（継承）されることも同時に確かめる。
// 実モデルの代わりに integration-tests/fake-openai-server.ts の偽 OpenAI 互換サーバーを使い、
// 応答（ツール呼び出し）の順序を完全に制御している。フック入力の生成は packages/core/src/hooks/hookEventHandler.ts。
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IS_CONTAINER_SANDBOX, TestRig } from '../test-helper.js';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';

// 【補足】記録用スクリプト（record.cjs）が JSONL ファイルへ 1 行ずつ書き出すフック呼び出しの記録。
// label はどのフック（'global' / 'a' / 'b'）が発火したか、input はフックに stdin で渡された JSON。
interface HookRecord {
  label: string;
  input: {
    hook_event_name: string;
    session_id: string;
    agent_id?: string;
    agent_type?: string;
    tool_name?: string;
    tool_input?: { file_path?: string };
  };
}

// 【補足】非同期処理の待ち合わせ用の簡易バリア。release() を呼ぶまで wait() は待機し、
// release されれば true、20 秒経っても release されなければ false を返す（テストが永久に止まらないための保険）。
// `let release!: ...` の `!` は「代入前に使わない」ことをコンパイラに約束する明確な代入アサーション
// （definite assignment assertion）。Promise のコンストラクタ内で resolve を外に持ち出す定番パターン。
// finally で clearTimeout しているのは、タイマーが残ってプロセス終了を遅らせないようにするため。
function barrier() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    release,
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          ready.then(() => true),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), 20_000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// The recorder uses the host Node executable and POSIX shell quoting.
// 記録スクリプトはホストの Node 実行ファイルと POSIX シェルのクォートを使う。
// 【補足】そのためコンテナサンドボックスや Windows ではこのスイートをスキップする（describe.skipIf）。
describe.skipIf(IS_CONTAINER_SANDBOX || process.platform === 'win32')(
  'subagent hook ownership',
  () => {
    const rig = new TestRig();
    afterEach(async () => {
      vi.unstubAllEnvs();
      await rig.cleanup();
    });

    it('isolates concurrent parent and sibling tool hooks while inheriting global hooks', async () => {
      // 【補足】検証の流れ:
      // 1. フック呼び出しを JSONL に追記する record.cjs を作り、グローバル設定の PreToolUse / SubagentStart に登録する。
      // 2. サブエージェント p01-a / p01-b を定義し、それぞれ自分専用の PreToolUse フック（label = 'a' / 'b'）を持たせる。
      // 3. HOME や QWEN_HOME などを一時ディレクトリへ向け（vi.stubEnv）、実ユーザーの設定が混ざらないようにする。
      // 4. 偽サーバーが親 → A をバックグラウンド起動 → 親が parent.txt を読む → B を起動、という順でツール呼び出しを返す。
      //    A と B はバリアで互いの read_file を待ち合わせ、両者のローカルフック登録が同時に存在する状態を作る。
      // 5. 各ファイルの read_file について、親は 'global' のみ、A/B は自分のラベルと 'global' だけが記録されること、
      //    agent_id が正しく付与され、session_id がすべて同一であることを確認する。
      await rig.setup('subagent-hook-owner');
      rig.mkdir('.qwen-home/agents');
      rig.mkdir('home');
      const log = join(rig.testDir!, 'hooks.jsonl');
      const recorder = rig.createFile(
        'record.cjs',
        `const fs = require('node:fs');
let raw = '';
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  fs.appendFileSync(process.argv[3], JSON.stringify({label: process.argv[2], input: JSON.parse(raw)}) + '\\n');
  console.log('{}');
});`,
      );
      // 【補足】記録スクリプトを起動するシェルコマンド文字列を作る。各要素をシングルクォートで囲み、
      // 内部の ' は '\'' に置換して POSIX シェル向けに安全にエスケープしている。
      const command = (label: string) =>
        [process.execPath, recorder, label, log]
          .map((part) => `'${part.replaceAll("'", "'\\''")}'`)
          .join(' ');
      const globalHook = [
        { hooks: [{ type: 'command', command: command('global') }] },
      ];
      rig.createFile(
        '.qwen-home/settings.json',
        JSON.stringify({
          $version: 4,
          hooks: { PreToolUse: globalHook, SubagentStart: globalHook },
        }),
      );
      for (const role of ['a', 'b']) {
        rig.createFile(
          `.qwen-home/agents/p01-${role}.md`,
          `---
name: p01-${role}
description: Hook owner regression agent ${role}
maxTurns: 3
tools:
  - read_file
hooks:
  PreToolUse:
    - matcher: '*'
      hooks:
        - type: command
          command: ${JSON.stringify(command(role))}
---
P01_ROLE_${role.toUpperCase()}
`,
        );
      }
      const files = Object.fromEntries(
        ['parent', 'a', 'b'].map((role) => [
          role,
          rig.createFile(`${role}.txt`, `${role} marker\n`),
        ]),
      );
      const emptySettings = rig.createFile('system.json', '{}');
      for (const [key, value] of Object.entries({
        HOME: join(rig.testDir!, 'home'),
        QWEN_HOME: join(rig.testDir!, '.qwen-home'),
        QWEN_RUNTIME_DIR: join(rig.testDir!, 'runtime'),
        QWEN_CODE_SYSTEM_SETTINGS_PATH: emptySettings,
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: emptySettings,
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      })) {
        vi.stubEnv(key, value);
      }
      const bRead = barrier();
      const aRead = barrier();
      const counts: Record<string, number> = {};
      const barrierFailures: string[] = [];
      // 【補足】偽 OpenAI サーバーのリクエストハンドラ。system メッセージに含まれるマーカー（P01_ROLE_A / P01_ROLE_B）で
      // 呼び出し元が A / B / 親のどれかを判定し、役割ごとのターン数（counts）に応じて返す応答を切り替える。
      // 親: ターン 0 で A をバックグラウンド起動、1 で parent.txt を読む、2 で B を起動、3 以降は A の読み取り完了を待って終了。
      const server = await startFakeOpenAIServer(async ({ body }) => {
        const messages = body['messages'] as Array<{
          role: string;
          content: unknown;
        }>;
        const system = messages
          .filter((m) => m.role === 'system')
          .map((m) => JSON.stringify(m.content))
          .join('\n');
        const role = system.includes('P01_ROLE_A')
          ? 'a'
          : system.includes('P01_ROLE_B')
            ? 'b'
            : 'parent';
        const turn = counts[role] ?? 0;
        counts[role] = turn + 1;
        if (role === 'parent') {
          if (turn === 0 || turn === 2) {
            const target = turn === 0 ? 'a' : 'b';
            return {
              toolCalls: [
                fakeToolCall('agent', {
                  description: `Run agent ${target}`,
                  prompt: 'Read your marker file.',
                  subagent_type: `p01-${target}`,
                  run_in_background: target === 'a',
                }),
              ],
            };
          }
          if (turn === 1)
            return {
              toolCalls: [
                fakeToolCall('read_file', { file_path: files['parent'] }),
              ],
            };
          if (!(await aRead.wait()))
            barrierFailures.push('parent awaited A read');
        } else if (turn === 0) {
          // A stays alive across the parent read and B's read. B then stays alive
          // until A has read, proving both local registrations overlap.
          // 日本語
          // A は親の読み取りと B の読み取りの間ずっと生存し続ける。その後 B は A が読み取るまで生存し続ける。
          // これにより、両者のローカルなフック登録が同時に存在する（重なる）ことを証明する。
          if (role === 'a' && !(await bRead.wait())) {
            barrierFailures.push('A awaited B read');
            return { content: 'barrier failed' };
          }
          return {
            toolCalls: [fakeToolCall('read_file', { file_path: files[role] })],
          };
        } else if (role === 'b') {
          bRead.release();
          if (!(await aRead.wait())) barrierFailures.push('B awaited A read');
        } else {
          aRead.release();
        }
        return { content: 'P01 done' };
      });
      try {
        const stdout = await rig.run(
          'Run the hook isolation scenario.',
          '--auth-type',
          'openai',
          '--model',
          'fake-model',
          '--openai-base-url',
          server.baseUrl,
          '--openai-api-key',
          'fake-key',
          '--max-wall-time',
          '45s',
          '--output-format',
          'json',
        );
        // 【補足】ツール呼び出しは agent ×2 と read_file ×3 の計 5 回すべて成功するはず。
        // read_file のフック記録は、親 1 件（global）＋ A 2 件（a, global）＋ B 2 件（b, global）＝ 5 件になる。
        expect(barrierFailures).toEqual([]);
        const output = JSON.parse(stdout) as Array<{
          type: string;
          subtype?: string;
          stats?: { tools: { totalSuccess: number; totalFail: number } };
        }>;
        const result = output.find((entry) => entry.type === 'result');
        expect(result?.subtype).toBe('success');
        expect(result?.stats?.tools).toMatchObject({
          totalSuccess: 5,
          totalFail: 0,
        });
        const records = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as HookRecord);
        const starts = records.filter(
          ({ input }) => input.hook_event_name === 'SubagentStart',
        );
        expect(starts).toHaveLength(2);
        const agentIds = Object.fromEntries(
          starts.map(({ input }) => [input.agent_type, input.agent_id]),
        );
        expect(agentIds['p01-a']).toBeTruthy();
        expect(agentIds['p01-b']).toBeTruthy();
        expect(agentIds['p01-a']).not.toBe(agentIds['p01-b']);
        const reads = records.filter(
          ({ input }) => input.tool_name === 'read_file',
        );
        for (const role of ['parent', 'a', 'b']) {
          const matches = reads.filter(
            ({ input }) =>
              basename(input.tool_input?.file_path ?? '') === `${role}.txt`,
          );
          expect(matches.map(({ label }) => label).sort(), role).toEqual(
            role === 'parent' ? ['global'] : [role, 'global'].sort(),
          );
          for (const { input } of matches) {
            expect(input.agent_id).toBe(
              role === 'parent' ? undefined : agentIds[`p01-${role}`],
            );
            expect(input.session_id).toBe(starts[0].input.session_id);
          }
        }
        expect(starts[0].input.session_id).toBeTruthy();
        expect(new Set(records.map(({ input }) => input.session_id)).size).toBe(
          1,
        );
        expect(reads).toHaveLength(5);
      } finally {
        aRead.release();
        bRead.release();
        await server.close();
      }
    }, 90_000);
  },
);
