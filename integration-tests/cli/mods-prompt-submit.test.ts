/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A Mod's `$.prompt.submit` on the built CLI in a headless run, through the
 * whole chain: the worker raises `prompt.submit` through the other hooks, the
 * session queues what arrives, the run starts a turn for it once idle, and the
 * model request, the transcript and the Mods' turn events all see it.
 *
 * 日本語
 * ビルド済み CLI のヘッドレス実行における Mod の `$.prompt.submit`（Mod から新しいプロンプトを投入する API）を、
 * 一連の流れ全体を通して検証する: ワーカーが他のフックを経由して `prompt.submit` イベントを発生させ、
 * セッションが届いたものをキューに入れ、実行がアイドルになった時点でそれ用のターンを開始し、
 * モデルへのリクエスト・トランスクリプト（会話記録）・Mods のターンイベントのすべてがそれを認識する。
 *
 * 【補足】このファイルの役割: 上記の E2E テスト。主な確認点は、(1) Mod 発のプロンプトは
 * `<qwen:mod-prompt mod="...">` で囲まれ「ユーザーが入力したものではない」旨の説明付きでモデルへ送られる、
 * (2) asUser: true ならユーザー自身の言葉としてそのまま送られる、(3) トランスクリプトに provenance（出所）が
 * real_user / mod_prompt として記録される、(4) Mod が毎ターン投入し続けても 8 ターンで打ち切られる（無限ループ防止）。
 */

import { execFile } from 'node:child_process';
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
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { removeScratchDir } from '../scratch-dir.js';

// 【補足】repo はリポジトリのルート、bundle はビルド済み CLI。run は execFile の Promise 版。json() は整形 JSON 書き出しヘルパー。
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = join(repo, 'dist/cli.js');
const run = promisify(execFile);
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

// 【補足】root 配下のファイルパスを再帰的にすべて列挙する（存在しなければ空配列）。トランスクリプトの .jsonl を探すのに使う。
function files(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(root, entry.name))
      : [join(root, entry.name)],
  );
}

type Message = { role: string; content?: unknown };
type Result = {
  messages: Array<Record<string, unknown>>;
  /** The last user message of each main-conversation model request. （メイン会話の各モデルリクエストにおける最後の user メッセージ） */
  prompts: string[];
  records: Array<Record<string, unknown>>;
};

// 【補足】OpenAI 形式の content（文字列またはテキスト部品の配列）をテキストに平坦化する。
const text = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: string }).text ?? '').join('\n')
      : '';

describe('$.prompt.submit in a headless run', () => {
  let server: FakeOpenAIServer | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (scratch) await removeScratchDir(scratch);
    scratch = undefined;
  });

  // 【補足】1 回分のヘッドレス実行を準備・実行して結果をまとめるヘルパー。
  // 1. 一時ディレクトリに HOME・ワークスペース・Mod プラグインを作る。Mod 本体には共通フック
  //    （session.start で prompt.submit が使えるかをログ、turn.start で入力をログ）に、引数 hooks の文字列を埋め込む。
  // 2. 偽モデル（毎回「Answer N」を返す）を起動し、プラグインをインストールして `-p 'Look for TODOs'` を実行する。
  // 3. 偽モデルへ届いたストリーミングリクエストごとに最後の user メッセージを取り出す（prompts）。
  // 4. 一時ディレクトリ配下の .jsonl（チャット記録）から、subtype の無い user レコードを集める（records）。
  async function headless(hooks: string): Promise<Result> {
    scratch = mkdtempSync(join(tmpdir(), 'qwen-mods-prompt-submit-'));
    const workspace = join(scratch, 'workspace');
    const home = join(scratch, 'home');
    const qwenHome = join(home, '.qwen');
    const plugin = join(scratch, 'followup-mod');
    for (const directory of [
      workspace,
      qwenHome,
      join(plugin, '.claude-plugin'),
      join(plugin, 'hooks'),
    ])
      mkdirSync(directory, { recursive: true });
    json(join(qwenHome, 'settings.json'), {
      experimental: { mods: true },
      general: { enableAutoUpdate: false, chatRecording: true },
      memory: E2E_MEMORY_SETTINGS_DEFAULTS,
      security: {
        folderTrust: { enabled: false },
        auth: { selectedType: 'openai' },
      },
    });
    json(join(plugin, '.claude-plugin/plugin.json'), {
      name: 'followup-mod',
      version: '1.0.0',
    });
    json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
    writeFileSync(
      join(plugin, 'hooks/register.js'),
      `export function register(on) {
        on('session.start', async ($, e, next) => {
          const { methods } = (await $.session.version()).qwen;
          $.ui.log('lists prompt.submit: ' + methods.includes('prompt.submit'));
          return next(e);
        });
        on('turn.start', ($, e, next) => { $.ui.log('turn.start: ' + e.text); return next(e); });
        ${hooks}
      }`,
    );

    let answered = 0;
    server = await startFakeOpenAIServer(({ body }) =>
      body['stream'] === true
        ? { content: `Answer ${++answered}` }
        : { content: '{}' },
    );
    const env = {
      PATH: process.env['PATH'],
      HOME: home,
      USERPROFILE: home,
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: join(scratch, 'runtime'),
      NO_PROXY: 'localhost,127.0.0.1',
      no_proxy: 'localhost,127.0.0.1',
      QWEN_SANDBOX: 'false',
      QWEN_CODE_DISABLE_CRON: '1',
      QWEN_CODE_DISABLE_UPDATE_CHECK: '1',
    };
    const cli = (args: string[]) =>
      run(process.execPath, [bundle, ...args], {
        cwd: workspace,
        env,
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
      });
    await cli(['extensions', 'install', plugin, '--consent']);
    const { stdout } = await cli([
      '-p',
      'Look for TODOs',
      '--auth-type',
      'openai',
      '--model',
      'fixture',
      '--openai-base-url',
      server.baseUrl,
      '--openai-api-key',
      'fixture',
      '--output-format',
      'json',
    ]);
    const prompts = server.requests
      .filter((request) => request.body['stream'] === true)
      .map((request) =>
        text(
          ((request.body['messages'] ?? []) as Message[])
            .filter((message) => message.role === 'user')
            .at(-1)?.content,
        ),
      );
    // The transcript is under the runtime dir.
    // 日本語: トランスクリプトはランタイムディレクトリの下にある。
    const records = files(scratch)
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
    return { messages: JSON.parse(stdout), prompts, records };
  }

  // 【補足】JSON 出力から Mod の ui.log に相当する system/ui_log メッセージの本文だけを取り出す。
  const logs = (result: Result) =>
    result.messages
      .filter(
        (message) =>
          message['type'] === 'system' && message['subtype'] === 'ui_log',
      )
      .map(
        (message) =>
          (message['data'] as { text?: string } | undefined)?.text ?? '',
      );

  // 【補足】最初のターン完了時に Mod が 1 回だけプロンプトを投入し、prompt.submit フックで追加コンテキストを足すケース。
  // 投入結果に origin（plugin / followup-mod）が含まれること、2 ターン目が Mod 発の枠（qwen:mod-prompt）付きで
  // 追加コンテキストと共にモデルへ送られること、記録上の出所が区別されること、最終結果が 2 ターン目の回答であることを確認する。
  it('runs the prompt as a turn of its own, framed, with the hooks context', async () => {
    const result = await headless(`
      let asked = false;
      on('turn.complete', async ($, e, next) => {
        if (!asked) {
          asked = true;
          const r = await $.prompt.submit({ text: 'List the TODOs you just mentioned.' });
          $.ui.log('submitted: ' + JSON.stringify(r));
        }
        return next(e);
      });
      on('prompt.submit', ($, e, next) =>
        next({ ...e, context: [...(e.context ?? []), 'Mod context: from ' + e.origin.kind] }));`);

    expect(logs(result)).toEqual([
      'lists prompt.submit: true',
      'turn.start: Look for TODOs',
      expect.stringContaining(
        '"origin":{"kind":"plugin","name":"followup-mod"}',
      ),
      'turn.start: List the TODOs you just mentioned.',
    ]);
    expect(result.prompts).toHaveLength(2);
    expect(result.prompts[1]).toContain(
      '<qwen:mod-prompt mod="followup-mod">\nList the TODOs you just mentioned.\n</qwen:mod-prompt>',
    );
    expect(result.prompts[1]).toContain('the user did not type it');
    expect(result.prompts[1]).toContain('Mod context: from plugin');
    // The record is the Mod's; the person's prompt stays theirs.
    // 日本語: そのレコードは Mod のものとして記録され、人間のプロンプトは人間のものとして残る。
    expect(
      result.records.map((record) => [
        record['provenance'],
        (record['systemPayload'] as { mod?: string } | undefined)?.mod,
      ]),
    ).toEqual([
      ['real_user', undefined],
      ['mod_prompt', 'followup-mod'],
    ]);
    expect(result.messages.at(-1)).toMatchObject({
      type: 'result',
      is_error: false,
      num_turns: 2,
      result: 'Answer 2',
    });
  });

  // 【補足】asUser: true で投入した場合は、Mod の枠で囲まれずにテキストがそのまま送られることを確認する。
  it('sends a prompt submitted as the person own words bare', async () => {
    const result = await headless(`
      let asked = false;
      on('turn.complete', async ($, e, next) => {
        if (!asked) { asked = true; await $.prompt.submit({ text: 'Say done', asUser: true }); }
        return next(e);
      });`);

    expect(result.prompts).toHaveLength(2);
    expect(result.prompts[1]).toMatch(/Say done$/);
    expect(result.prompts[1]).not.toContain('qwen:mod-prompt');
  });

  // 【補足】毎ターン投入し続ける Mod でも、人間の最後のプロンプト以降に Mod が開始できるターンは 8 回までで、
  // それを超えると拒否（refused / drop）されて実行が正常終了することを確認する。
  it('stops a hook that submits at every turn at the limit', async () => {
    const result = await headless(`
      let n = 0;
      on('turn.complete', async ($, e, next) => {
        const r = await $.prompt.submit({ text: 'again ' + ++n });
        if ('drop' in r) $.ui.log('dropped: ' + r.drop);
        return next(e);
      });`);

    // The person's turn and eight of the Mod's.
    // 日本語: 人間のターン 1 回と、Mod のターン 8 回。
    expect(result.prompts).toHaveLength(9);
    expect(logs(result)).toContain(
      '$.prompt.submit refused: the Mods have started 8 turns since the last prompt from the person',
    );
    expect(logs(result)).toContain(
      'dropped: the Mods have started 8 turns since the last prompt from the person',
    );
    expect(result.messages.at(-1)).toMatchObject({
      type: 'result',
      is_error: false,
      num_turns: 9,
    });
  });
});
