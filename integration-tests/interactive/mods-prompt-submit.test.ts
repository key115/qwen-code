/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A Mod's `$.prompt.submit` in the terminal, Ink or OpenTUI, on the built CLI
 * in a real terminal: the prompt a hook submits once a turn ends runs as a
 * turn of its own once the session is idle, under a line naming the Mod, and
 * the Mods' prompts stop at their limit.
 *
 * 日本語
 * Mod の `$.prompt.submit` を、Ink / OpenTUI どちらかの端末上で、ビルド済み CLI を実際の端末で動かして検証する。
 * ターン終了時にフックが送信したプロンプトは、セッションが待機状態（idle）になってから独立したターンとして
 * 実行され、その上に Mod の名前を示す行が表示される。また Mod によるプロンプト送信は上限で止められる。
 */

// 【補足】このファイルの役割:
// Mod が `$.prompt.submit({ text })` でユーザーの代わりにプロンプトを送れる機能の E2E テスト。
// 確認すること:
// - 送られたプロンプトは画面上で「Mod <名前>: <本文>」と表示され、人間の入力と区別できる。
// - モデルには <qwen:mod-prompt mod="..."> タグで囲んだ形で送られる（モデルにも出所が分かる）。
// - 会話記録（.jsonl）には provenance（出所）が 'mod_prompt' として保存される。
// - 毎ターン送信し続ける Mod でも、人間の入力から 8 ターンで打ち切られる（無限ループ防止）。
// 実装は packages/core/src/mods/ にある。

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { InteractiveSession } from './interactive-session.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';
import { removeScratchDir } from '../scratch-dir.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = join(repo, 'dist/cli.js');
const renderer = pickE2eRenderer();
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

// 【補足】ディレクトリ配下の全ファイルを再帰的に列挙する（会話記録の .jsonl を探すため）。
function files(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(root, entry.name))
      : [join(root, entry.name)],
  );
}

type Message = { role: string; content?: unknown };
// 【補足】メッセージの content（文字列、または { text } パーツの配列）を文字列に直す。
const text = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: string }).text ?? '').join('\n')
      : '';

describe(`$.prompt.submit in the ${renderer} terminal`, () => {
  let server: FakeOpenAIServer | undefined;
  let session: InteractiveSession | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    await session?.close();
    session = undefined;
    await server?.close();
    server = undefined;
    if (scratch) await removeScratchDir(scratch);
    scratch = undefined;
  });

  // 【補足】隔離環境で Mod 入りの CLI を起動する共通ヘルパー。hooks は register(on) 関数の本体
  // （JS コード文字列）。偽サーバーは本会話（stream: true）には 'Answer <通し番号>' を、
  // それ以外の補助リクエストには '{}' を返す。拡張機能は `qwen extensions install` でインストールする。
  async function start(hooks: string) {
    scratch = mkdtempSync(
      join(tmpdir(), `qwen-mods-prompt-submit-${renderer}-`),
    );
    const workspace = join(scratch, 'workspace');
    const qwenHome = join(scratch, 'home');
    const plugin = join(scratch, 'followup-mod');
    const env = {
      PATH: process.env['PATH'],
      TERM: 'xterm-256color',
      LANG: 'en_US.UTF-8',
      HOME: join(scratch, 'os-home'),
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1',
      QWEN_CODE_DISABLE_CRON: '1',
      QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
      QWEN_SANDBOX: 'false',
    };
    for (const directory of [
      workspace,
      qwenHome,
      env.HOME,
      join(plugin, '.claude-plugin'),
      join(plugin, 'hooks'),
    ])
      mkdirSync(directory, { recursive: true });
    json(join(qwenHome, 'settings.json'), {
      experimental: { mods: true },
      general: {
        enableAutoUpdate: false,
        chatRecording: true,
        showSessionRecap: false,
      },
      ui: { enableFollowupSuggestions: false },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      security: {
        folderTrust: { enabled: true },
        auth: { selectedType: 'openai' },
      },
    });
    json(join(qwenHome, 'trustedFolders.json'), {
      [workspace]: 'TRUST_FOLDER',
    });
    json(join(plugin, '.claude-plugin/plugin.json'), {
      name: 'followup-mod',
      version: '1.0.0',
    });
    json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
    writeFileSync(
      join(plugin, 'hooks/register.js'),
      `export function register(on) { ${hooks} }`,
    );

    let answered = 0;
    server = await startFakeOpenAIServer(({ body }) =>
      body['stream'] === true
        ? { content: `Answer ${++answered}` }
        : { content: '{}' },
    );
    const cli = resolveE2eCliCommand(renderer);
    execFileSync(cli, [bundle, 'extensions', 'install', plugin, '--consent'], {
      cwd: workspace,
      env,
      timeout: 60_000,
      stdio: 'pipe',
    });
    session = await InteractiveSession.start({
      cols: 160,
      rows: 50,
      cwd: workspace,
      env,
      inheritEnv: false,
      command: {
        bin: cli,
        args: [
          bundle,
          '--auth-type',
          'openai',
          '--model',
          'fixture',
          '--openai-base-url',
          server.baseUrl,
          '--openai-api-key',
          'fixture',
        ],
      },
    });
    await session.idle(1000, 20_000);
    return session;
  }

  /** The last user message of each main-conversation model request. （本会話の各モデルリクエストにおける最後のユーザーメッセージ。つまり各ターンで送られたプロンプトの一覧） */
  const prompts = () =>
    server!.requests
      .filter((request) => request.body['stream'] === true)
      .map((request) =>
        text(
          ((request.body['messages'] ?? []) as Message[])
            .filter((message) => message.role === 'user')
            .at(-1)?.content,
        ),
      );

  // 【補足】会話記録（.jsonl）から、subtype の無い通常の user レコード（＝各ターンのプロンプト）だけを取り出す。
  const records = () =>
    files(scratch!)
      .filter((file) => file.endsWith('.jsonl'))
      .flatMap((file) =>
        readFileSync(file, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      )
      .filter(
        (record) =>
          record['type'] === 'user' && record['subtype'] === undefined,
      );

  // 【補足】最初のターン終了（turn.complete）時に 1 回だけ追加プロンプトを送る Mod。
  // `void` は送信の Promise を待たずに捨てることを明示する（フック内で待つと、ターン終了処理を
  // 止めてしまうため【推測】）。2 つ目の応答（Answer 2）が出るまで待ち、次を確認する:
  // 画面の「Mod followup-mod: ...」行、モデルに送られた <qwen:mod-prompt> タグ、記録上の出所
  // （1 件目は real_user、2 件目は mod_prompt で systemPayload.mod に Mod 名）。
  it('runs the prompt a hook submits once idle, under a line naming the Mod', async () => {
    const nonce = randomUUID().slice(0, 8);
    const terminal = await start(`
      let asked = false;
      on('turn.complete', ($, e, next) => {
        if (!asked) {
          asked = true;
          void $.prompt.submit({ text: 'Follow up ${nonce}' });
        }
        return next(e);
      });`);

    await terminal.send(`Look ${nonce}`);
    await terminal.waitForScreen(
      (screen) => screen.includes('Answer 2'),
      "the Mod prompt's answer",
      60_000,
    );

    expect(await terminal.screen()).toContain(
      `Mod followup-mod: Follow up ${nonce}`,
    );
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain(
      `<qwen:mod-prompt mod="followup-mod">\nFollow up ${nonce}\n</qwen:mod-prompt>`,
    );
    expect(
      records().map((record) => [
        record['provenance'],
        (record['systemPayload'] as { mod?: string } | undefined)?.mod,
      ]),
    ).toEqual([
      ['real_user', undefined],
      ['mod_prompt', 'followup-mod'],
    ]);
  });

  // 【補足】毎ターン終了時に必ずプロンプトを送る Mod は、そのままだと永遠にモデルを呼び続ける。
  // 人間の最後の入力から 8 ターンで「$.prompt.submit refused」と表示して止まることを確認する。
  it('stops a hook that submits at every turn at the limit', async () => {
    const terminal = await start(`
      let n = 0;
      on('turn.complete', ($, e, next) => {
        void $.prompt.submit({ text: 'again ' + ++n });
        return next(e);
      });`);

    await terminal.send('Start');
    await terminal.waitForScreen(
      (screen) => screen.includes('$.prompt.submit refused'),
      'the limit line',
      120_000,
    );
    await terminal.idle(2000, 30_000);

    // The person's turn and eight of the Mod's.
    // 人間のターン 1 回と、Mod のターン 8 回（合計 9 リクエスト）。
    expect(prompts()).toHaveLength(9);
    expect(await terminal.screen()).toContain(
      'the Mods have started 8 turns since the last prompt from the person',
    );
  });
});
