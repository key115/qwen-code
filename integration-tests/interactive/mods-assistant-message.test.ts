/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A Mod's `ui.render` hook on reply and thinking rows, on the built CLI in a
 * real terminal: once a reply block is complete, or a thought is complete and
 * expanded, the row shows the text the hook passed down, while the stored
 * reply and what the model reads next keep the original.
 *
 * 日本語
 * Mod（拡張機能に含めるフックモジュール）の `ui.render` フックを、応答行と思考（thinking）行に対して、
 * ビルド済み CLI を実際の端末で動かして検証する。応答ブロックが完成したとき、または思考が完成して
 * 展開されたとき、その行にはフックが下流へ渡したテキストが表示される。一方、保存される応答と、
 * 次にモデルが読む内容は元のテキストのまま保たれる。
 */

// 【補足】このファイルの役割:
// Mods は実験的機能（settings の experimental.mods）で、拡張機能の hooks/register.js が
// `register(on)` を export し、`on('イベント名', ハンドラー)` で CLI 内部のイベントに割り込める仕組み。
// - 'ui.render': 画面のコンポーネント（AssistantMessage / Thinking など）を描画する直前に props を書き換えられる。
//   ハンドラーの `next(e)` を呼ぶと次の処理へ進み、`next({...e, props: {...}})` で書き換えた props を渡せる。
// - 'model.complete': Mod 内から `$.model.complete()` でモデルを呼んだときに割り込み、代わりに応答できる。
// このテストは「表示だけを書き換え、会話履歴（.jsonl に保存される記録）やモデルへの送信内容は変えない」
// ことを、/branch（会話の分岐）や /clear（新しいセッション）をまたいで確認する。
// 実装は packages/core/src/mods/（runtime.ts, render-tree.ts など）。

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
  type FakeOpenAIResponse,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';
import { removeScratchDir } from '../scratch-dir.js';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = join(repo, 'dist/cli.js');
const renderer = pickE2eRenderer();
// 【補足】JSON を整形してファイルに書くヘルパー。
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

// 【補足】ディレクトリ配下の全ファイルパスを再帰的に列挙する（会話記録の .jsonl を探すのに使う）。
function files(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(join(root, entry.name))
      : [join(root, entry.name)],
  );
}

type Message = { role: string; content?: unknown };
// A reply block of several paragraphs and a fenced block with a tab.
// 複数の段落と、タブを含むコードブロック（```sh）からなる応答ブロック。n 番目の応答であることを本文に含める。
const reply = (n: number) =>
  `Answer ${n} reads plainly.\n\nSecond paragraph ${n}.\n\n\`\`\`sh\n\techo ${n}\n\`\`\``;
// 【補足】OpenAI 形式のメッセージ content は文字列か、{ text } パーツの配列のどちらか。どちらでも文字列に直す。
const text = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part as { text?: string }).text ?? '').join('\n')
      : '';

describe(`Reply rows in the ${renderer} terminal`, () => {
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

  // 【補足】隔離された環境で CLI を起動する共通ヘルパー。
  // 1. 一時ディレクトリにワークスペース・QWEN_HOME・OS の HOME を作り、親の環境変数を一切引き継がない
  //    最小限の env を用意する（cron・更新確認・サンドボックスは無効）。
  // 2. settings.json で Mods を有効化し、会話記録（chatRecording）をオンにする（保存内容を検査するため）。
  // 3. 偽の OpenAI 互換サーバーを起動する。stream: true の本会話リクエストには respond(n) を、
  //    それ以外（補助的なリクエスト）には '{}' を返す。
  // 4. plugins の各エントリから拡張機能（.claude-plugin/plugin.json + hooks/register.js）を生成し、
  //    `qwen extensions install <path> --consent` でインストールする。
  // 5. InteractiveSession で CLI を起動し、出力が落ち着くまで待つ。
  // plugins は「拡張機能名 → register 関数の本体（JS コード文字列）」の対応表。
  async function start(
    plugins: Record<string, string>,
    respond = (n: number): FakeOpenAIResponse => ({ content: reply(n) }),
  ) {
    scratch = mkdtempSync(
      join(tmpdir(), `qwen-mods-assistant-message-${renderer}-`),
    );
    const workspace = join(scratch, 'workspace');
    const qwenHome = join(scratch, 'home');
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
    for (const directory of [workspace, qwenHome, env.HOME])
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

    let answered = 0;
    server = await startFakeOpenAIServer(({ body }) =>
      body['stream'] === true ? respond(++answered) : { content: '{}' },
    );
    const cli = resolveE2eCliCommand(renderer);
    for (const [name, hooks] of Object.entries(plugins)) {
      const plugin = join(scratch, name);
      mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
      mkdirSync(join(plugin, 'hooks'), { recursive: true });
      json(join(plugin, '.claude-plugin/plugin.json'), {
        name,
        version: '1.0.0',
      });
      json(join(plugin, 'hooks/hooks.json'), { modules: ['./register.js'] });
      writeFileSync(
        join(plugin, 'hooks/register.js'),
        `export function register(on) { ${hooks} }`,
      );
      execFileSync(
        cli,
        [bundle, 'extensions', 'install', plugin, '--consent'],
        { cwd: workspace, env, timeout: 60_000, stdio: 'pipe' },
      );
    }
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

  /** Every message of the last main-conversation model request. （本会話として最後にモデルへ送ったリクエストの全メッセージ。"role: 本文" 形式の文字列配列） */
  const lastRequest = () =>
    (
      (server!.requests
        .filter((request) => request.body['stream'] === true)
        .at(-1)?.body['messages'] ?? []) as Message[]
    ).map((message) => `${message.role}: ${text(message.content)}`);

  // 【補足】一時ディレクトリ内の会話記録（.jsonl。1 行 1 JSON レコード）から、アシスタントの応答レコードの
  // message 部分を JSON 文字列で取り出す。表示の書き換えが保存内容に漏れていないかの検査に使う。
  const storedReplies = () =>
    files(scratch!)
      .filter((file) => file.endsWith('.jsonl'))
      .flatMap((file) =>
        readFileSync(file, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>),
      )
      .filter((record) => record['type'] === 'assistant')
      .map((record) => JSON.stringify(record['message']));

  // 【補足】応答行（AssistantMessage）の書き換えを検証する。2 つの Mod を入れる:
  // - upper-model: 'model.complete' に割り込み、Mod からのモデル呼び出しに「入力を大文字にした文字列」で
  //   自分で答える（実際のプロバイダーには問い合わせない）。
  // - shout-rows: 'ui.render' で応答行を「Shouted <nonce> s<セッション番号>: <大文字化した本文>」に書き換える。
  //   1 つ目の応答には行を追加し、2 つ目は最初の段落だけに縮める（行の高さが変わるケースを作る）。
  //   /clear 後の 3 つ目では、そのセッションが自分の履歴だけを描画しているかを Clean / Stale で示す。
  // 検証の流れ: 1 回目送信 → 2 回目送信（順序・重複なし・元テキストの保存を確認）→ /branch → /clear → 3 回目送信。
  it('shows the text a hook rewrote once the block is complete, and keeps the original', async () => {
    // The first reply is drawn longer than it was, the second shorter, so
    // the rows above the bottom change height.
    // 1 つ目の応答は元より長く、2 つ目は短く描画されるので、最下部より上にある行の高さが変わる。
    // 【補足】nonce（毎回ランダムな 8 文字）を含めることで、前回実行の表示や記録と取り違えないようにする。
    const nonce = randomUUID().slice(0, 8);
    const terminal = await start({
      // Answers every model call itself, so no provider is asked.
      // すべてのモデル呼び出しに自分で答えるので、プロバイダーには問い合わせない。
      'upper-model': `
        on('model.complete', ($, e) => ({ value: { isAnswered: true,
          text: e.prompt.toUpperCase(), usage: { input_tokens: 0, output_tokens: 0,
          cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }));`,
      // Marks each row with the session that drew it: s1, s2, ...
      // 各行に、それを描画したセッションの印（s1, s2, ...）を付ける。
      'shout-rows': `
        const sessions = [];
        const rowsBySession = new Map();
        on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
          const session = await $.session.id();
          if (!sessions.includes(session)) sessions.push(session);
          const rows = rowsBySession.get(session) ?? [];
          rows.push(e.props.text);
          rowsBySession.set(session, rows);
          const r = await $.model.complete({ model: 'haiku', prompt: e.props.text });
          if (!r.isAnswered) return next(e);
          const text = r.text.includes('ANSWER 1')
            ? r.text + '\\n\\nExtra line A.\\n\\nExtra line B.'
            : r.text.split('\\n\\n')[0];
          // The session after /clear draws only its own transcript.
          const afterClear = r.text.includes('ANSWER 3')
            ? (rows.every((row) => row.includes('Answer 3')) ? ' Clean switch.' : ' Stale switch.')
            : '';
          const mark = 's' + (sessions.indexOf(session) + 1);
          return next({ ...e, props: { ...e.props,
            text: 'Shouted ${nonce} ' + mark + ': ' + text + afterClear } });
        });`,
    });

    await terminal.send(`Look ${nonce}`);
    await terminal.waitForScreen(
      (screen) => screen.includes('Extra line B.'),
      'the rewritten reply row',
      60_000,
    );
    const first = await terminal.screen();
    expect(first).toContain(`Shouted ${nonce} s1: ANSWER 1 READS PLAINLY.`);
    expect(first).toContain('ECHO 1');
    expect(first).not.toContain('Answer 1 reads plainly.');

    // The stored reply and what the model reads next keep the original.
    // 保存される応答と、次にモデルが読む内容は元のテキストのまま。
    await terminal.idle(300, 20_000);
    await terminal.send(`Again ${nonce}`);
    await terminal.waitForScreen(
      (screen) =>
        screen.includes(`Shouted ${nonce} s1: ANSWER 2 READS PLAINLY.`) &&
        !screen.includes('Second paragraph 2.'),
      'the second rewritten row',
      60_000,
    );
    // Every row is whole, once, and in order around the rows that changed.
    // 高さが変わった行の前後でも、すべての行が欠けずに、1 回だけ、正しい順序で表示されている。
    // 【補足】split(line).length - 1 で出現回数を数え、indexOf の位置が昇順に並んでいるかで順序を確認する。
    // その後、モデルへの最新リクエストと保存された応答には元のテキストがあり、"Shouted" が無いことを確かめる。
    const screen = await terminal.screen();
    const order = [
      `Look ${nonce}`,
      `Shouted ${nonce} s1: ANSWER 1 READS PLAINLY.`,
      'SECOND PARAGRAPH 1.',
      'ECHO 1',
      'Extra line A.',
      'Extra line B.',
      `Again ${nonce}`,
      `Shouted ${nonce} s1: ANSWER 2 READS PLAINLY.`,
    ];
    for (const line of order)
      expect(screen.split(line).length - 1, line).toBe(1);
    const at = order.map((line) => screen.indexOf(line));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(screen).not.toContain('SECOND PARAGRAPH 2');
    expect(lastRequest().join('\n')).toContain(
      'assistant: Answer 1 reads plainly.\n\nSecond paragraph 1.',
    );
    expect(lastRequest().join('\n')).not.toContain('Shouted');
    expect(storedReplies().join('\n')).toContain('Answer 1 reads plainly.');
    expect(storedReplies().join('\n')).not.toContain('Shouted');

    // The branch's transcript carries both replies, and each is drawn again
    // for the branch's session even where the transcript switched first.
    // 分岐先（/branch）のトランスクリプトには両方の応答が引き継がれ、トランスクリプトが先に切り替わった
    // 場合でも、それぞれが分岐先のセッション（s2）用に描画し直される（s1 の印は残らない）。
    await terminal.idle(300, 20_000);
    await terminal.send('/branch');
    const branched = await terminal.waitForScreen(
      (screen) =>
        screen.includes(`Shouted ${nonce} s2: ANSWER 1 READS PLAINLY.`) &&
        screen.includes(`Shouted ${nonce} s2: ANSWER 2 READS PLAINLY.`),
      'the inherited rows drawn for the branch',
      60_000,
    );
    expect(branched).not.toContain(`Shouted ${nonce} s1:`);

    // 【補足】/clear で新しいセッション（s3）を始める。その応答に "Clean switch." が付けば、新セッションの
    // フックは自分の応答だけを受け取っており、前のセッションの行が混ざっていないことになる。
    await terminal.idle(300, 20_000);
    await terminal.send('/clear');
    await terminal.waitForScreen(
      (screen) =>
        !screen.includes(`Again ${nonce}`) &&
        screen.includes('Type your message'),
      'the cleared transcript',
      60_000,
    );
    await terminal.idle(300, 20_000);
    await terminal.send(`After clear ${nonce}`);
    const afterClear = await terminal.waitForScreen(
      (screen) =>
        screen.includes(`Shouted ${nonce} s3: ANSWER 3 READS PLAINLY.`),
      'the new session reply',
      60_000,
    );
    expect(afterClear).toContain('Clean switch.');
  });

  // 【補足】思考（Thinking）行の書き換えを検証する。偽モデルは reasoning（思考内容）付きで応答する。
  // - 思考は既定で折りたたまれており、その間はフックが呼ばれない（Mod からのモデル呼び出しも 0 件）。
  // - Ctrl+O（'\x0f'）で展開すると、フックが 1 回だけ実行され、書き換え後のテキストが表示される。
  // - 一度折りたたんで再展開しても、保持済みの結果（#1）が再利用され、フックのモデル呼び出しは増えない。
  // - 保存される会話記録には元の思考内容が残り、書き換え後の文字列は入らない。
  it('shows the text a hook rewrote for a complete thought only once it is expanded', async () => {
    const nonce = randomUUID().slice(0, 8);
    const renderPrompt = `Render thought ${nonce}`;
    const terminal = await start(
      {
        // Count requests at the server even when their answer is offscreen.
        // 応答が画面外にあっても、リクエスト数はサーバー側で数える。
        // 【補足】この Mod は upper-model のような自前応答をしないので、$.model.complete は偽サーバーに届く
        // （stream ではないリクエストとして）。それを renderRequests() で数える。
        'ponder-rows': `
          let renders = 0;
          on('ui.render', { component: 'Thinking' }, async ($, e, next) => {
            const result = await $.model.complete({ model: 'sonnet', prompt: '${renderPrompt}' });
            if (!result.isAnswered) return next(e);
            return next({ ...e, props: { ...e.props, text: 'Pondered ${nonce} #' + ++renders + ': '
              + e.props.text.toUpperCase() } });
          });`,
      },
      (n) => ({
        reasoning: `Plan the answer ${n} carefully.`,
        content: `Answer ${n} is ready.`,
      }),
    );
    // 【補足】Mod の ui.render フックが発行したモデル呼び出し（本会話ではない stream: false のリクエストで、
    // メッセージ本文が renderPrompt と一致するもの）だけを抽出する。
    const renderRequests = () =>
      server!.requests.filter(
        ({ body }) =>
          body['stream'] !== true &&
          ((body['messages'] ?? []) as Message[]).some(
            (message) => text(message.content) === renderPrompt,
          ),
      );

    await terminal.send(`Think ${nonce}`);
    const collapsed = await terminal.waitForScreen(
      (screen) =>
        screen.includes('Answer 1 is ready.') &&
        screen.includes('ctrl+o to expand'),
      'the reply under a collapsed thought',
      60_000,
    );
    expect(collapsed).not.toContain('Pondered');
    expect(collapsed).not.toContain('Plan the answer 1');

    // 【補足】折りたたみ中はフック未実行（0 件）。'\x0f' は Ctrl+O で、思考の展開 / 折りたたみを切り替える。
    await terminal.idle(300, 20_000);
    expect(renderRequests()).toHaveLength(0);
    terminal.pressKey('\x0f');
    const expanded = await terminal.waitForScreen(
      (screen) =>
        screen.includes(`Pondered ${nonce} #1: PLAN THE ANSWER 1 CAREFULLY.`),
      'the rewritten thought',
      60_000,
    );
    expect(expanded).not.toContain('Plan the answer 1 carefully.');
    expect(expanded).toContain('Answer 1 is ready.');
    expect(renderRequests()).toHaveLength(1);

    // Collapsed and expanded again, the thought draws its kept answer.
    // 折りたたんでから再び展開すると、思考行は保持していた結果をそのまま描画する（フックを再実行しない）。
    await terminal.idle(300, 20_000);
    terminal.pressKey('\x0f');
    await terminal.waitForScreen(
      (screen) => !screen.includes('Pondered'),
      'the collapsed thought',
      60_000,
    );
    await terminal.idle(300, 20_000);
    terminal.pressKey('\x0f');
    const again = await terminal.waitForScreen(
      (screen) => screen.includes(`Pondered ${nonce} #`),
      'the thought expanded again',
      60_000,
    );
    expect(again).toContain(`Pondered ${nonce} #1:`);
    await terminal.idle(1_000, 20_000);
    expect(renderRequests()).toHaveLength(1);

    const stored = files(scratch!)
      .filter((file) => file.endsWith('.jsonl'))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n');
    expect(stored).toContain('Plan the answer 1 carefully.');
    expect(stored).not.toContain('Pondered');
  });
});
