/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { E2E_MEMORY_SETTINGS_DEFAULTS } from '../e2e-memory-defaults.js';
import { startFakeOpenAIServer } from '../fake-openai-server.js';
import { pickE2eRenderer, resolveE2eCliCommand } from '../renderer-matrix.js';
import { InteractiveSession } from './interactive-session.js';
import { createUntil } from './wait.js';

// 【補足】このファイルの役割: 実際の CLI（dist/cli.js）を擬似端末上で起動する TUI 受け入れテスト。
// 「入力欄（composer）に打った内容の所有権」が、モデル応答中・待機中・画像貼り付け時のどの場面でも
// 正しく保たれ、意図したタイミングで意図した内容がモデルへ送られることを確かめる。具体的には:
//   1. 待機中に Ctrl+Q（QUEUE_MESSAGE: 次ターンへのキュー投入）を押すと、その場で送信される
//   2. 応答ストリーム中の Ctrl+Q は送信されずに保留され、応答完了後に送られる
//   3. 貼り付けた画像パスがチップ（clipboard-… 表示）になり、端末サイズを変えても消えない
//   4. 画像 + キャプションが、待機中は即送信、応答中はキュー経由で送られ、画像バイト列が正しく届く
// レンダラー（ink / opentui）とランタイム（node / bun）の組み合わせは renderer-matrix.ts が
// 環境変数から選ぶ。結果は .qwen/e2e-tests/tui-input-ownership/ 配下に証跡として保存される。

// 【補足】root はリポジトリのルート。ESM では Java の getClass().getResource() や CommonJS の __dirname が
// 直接使えないため、import.meta.url（このファイルの URL）からパスを組み立てる。

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const renderer = pickE2eRenderer();
const runtime = resolveE2eCliCommand(renderer);
const sha = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');
const json = (file: string, value: unknown) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
// 【補足】1x1 ピクセルの最小 PNG 画像（base64 埋め込み）。貼り付けテストに使い、モデルへ届いた
// バイト列のハッシュと比較して画像が壊れず送られたかを確認する。
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
);
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const until = createUntil(15_000);

it(`preserves composer ownership through ${runtime}+${renderer} product requests`, async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'qwen-input-ownership-'));
  const workspace = join(scratch, 'workspace');
  const home = join(scratch, 'home');
  const runtimeDir = join(scratch, 'runtime');
  const system = join(scratch, 'system.json');
  const defaults = join(scratch, 'defaults.json');
  const output =
    process.env['QWEN_TUI_ACCEPTANCE_OUT'] ??
    join(root, '.qwen/e2e-tests/tui-input-ownership');
  for (const directory of [workspace, home, runtimeDir, output])
    mkdirSync(directory, { recursive: true });
  // 【補足】証跡の出力先。QWEN_TUI_ACCEPTANCE_OUT で上書きでき、実行ごとに一意なサブディレクトリを作る。
  const evidence = mkdtempSync(join(output, `input-${runtime}-${renderer}-`));
  const imagePath = join(workspace, 'image 甲.png');
  writeFileSync(imagePath, image);
  json(join(home, 'settings.json'), {
    security: {
      auth: { selectedType: 'openai' },
      folderTrust: { enabled: false },
    },
    general: { enableAutoUpdate: false, showSessionRecap: false },
    ui: { enableFollowupSuggestions: false },
    memory: E2E_MEMORY_SETTINGS_DEFAULTS,
  });
  // 【補足】フェイクモデルの応答を「途中で止めておく」ための仕組み。held / heldImage は外から
  // release() / releaseImage() を呼ぶまで解決しない Promise（Java の CountDownLatch に近い使い方）。
  // `let release!:` の `!` は「代入はコールバック内で必ず行われる」とコンパイラに伝える明確な代入アサーション。
  let release!: () => void;
  let releaseImage!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const heldImage = new Promise<void>((done) => {
    releaseImage = done;
  });
  // 【補足】フェイクモデルの応答シナリオ（requestIndex はリクエストの通し番号、0 始まり）:
  //   - 1 番と 4 番: 'HELD_n' を 1 チャンク流した後、held / heldImage が解決するまで停止する
  //     （= 「モデル応答ストリーム中」の状態を任意の長さだけ作る）
  //   - それ以外: 'REPLY_n_DONE' を即座に返す
  const server = await startFakeOpenAIServer(({ requestIndex }) =>
    requestIndex === 1 || requestIndex === 4
      ? {
          contentChunks: [`HELD_${requestIndex}`, '_END'],
          holdAfterChunks: 1,
          holdUntil: requestIndex === 1 ? held : heldImage,
        }
      : { content: `REPLY_${requestIndex}_DONE` },
  );
  // 【補足】frames は検査時点の画面スナップショット、failure は失敗理由。例外を catch して
  // failure に記録し、finally で後始末と証跡保存を必ず済ませてから最後に throw し直す構成。
  let session: InteractiveSession | undefined;
  const frames: Record<string, string> = {};
  let failure: string | undefined;
  try {
    json(system, { $version: 4 });
    json(defaults, { $version: 4 });
    // 【補足】inheritEnv: false で親プロセスの環境変数を引き継がず、必要なものだけを明示的に渡す。
    // HOME / QWEN_HOME / 設定パスを一時ディレクトリに向け、開発者の実設定の影響を排除する。
    // --approval-mode default はツール実行時に承認を求める通常モード。
    session = await InteractiveSession.start({
      cwd: workspace,
      cols: 100,
      rows: 30,
      inheritEnv: false,
      env: {
        PATH: process.env['PATH'],
        HOME: scratch,
        QWEN_HOME: home,
        QWEN_RUNTIME_DIR: runtimeDir,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: system,
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: defaults,
        TERM: 'xterm-256color',
        LANG: 'en_US.UTF-8',
        QWEN_CODE_LANG: 'en',
        QWEN_SANDBOX: 'false',
        QWEN_CODE_DISABLE_CRON: '1',
        QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
        QWEN_CODE_MODELS_DEV_REFRESH: 'off',
        NO_PROXY: 'localhost,127.0.0.1',
        no_proxy: 'localhost,127.0.0.1',
      },
      args: [
        '--auth-type',
        'openai',
        '--openai-api-key',
        'fixture',
        '--openai-base-url',
        server.baseUrl,
        '--model',
        'qwen-vl-baseline',
        '--approval-mode',
        'default',
      ],
    });
    // 【補足】テスト内のヘルパー関数:
    //   - visible(text): 画面に text が出るまで待ち、その画面を frames に記録して描画が落ち着くまで待つ
    //   - type(text): 1 文字ずつ 8ms 間隔でキー入力する（人間のタイピングに近い入力を再現）
    //   - pasteImage(): ブラケットペースト（\x1b[200~ … \x1b[201~ で囲む端末の貼り付け方式）で
    //     画像パスを貼り付け、入力欄で画像チップ（clipboard-…）に変換されるまで待つ
    // `const active = session;` は、クロージャ内で session が undefined でない型として扱うための代入。
    const active = session;
    const visible = async (text: string) => {
      await until(
        async () => (await active.viewport()).includes(text),
        `missing visible text: ${text}`,
      );
      frames[text] = await active.viewport();
      await active.idle(250, 750);
    };
    const type = async (text: string) => {
      await active.idle(150, 500);
      for (const char of text) {
        active.pressKey(char);
        await sleep(8);
      }
      await active.idle(150, 500);
    };
    const pasteImage = async () => {
      await active.idle(150, 500);
      active.pressKey('\x1b[200~' + JSON.stringify(imagePath) + '\x1b[201~');
      await until(
        async () => /clipboard-/.test(await active.viewport()),
        'image path must become a chip',
      );
      await active.idle(250, 750);
    };
    await visible('Type your message');
    await until(
      async () => !(await active.viewport()).includes('Initializing...'),
      'initialization completes',
    );
    // 【補足】シナリオ 1: 待機中の Ctrl+Q（\x11）は即送信される → リクエスト 0 が飛ぶ。
    // 日本語や絵文字（サロゲートペア）を混ぜ、マルチバイト文字が欠けずに届くことも確かめる。
    await type('IDLE_CTRL_Q_甲🙂');
    active.pressKey('\x11');
    await visible('REPLY_0_DONE');
    expect(server.requests).toHaveLength(1);
    // 【補足】シナリオ 2: HOLD_TEXT でリクエスト 1 を送り、応答を HELD_1 で止める。その間に
    // Ctrl+Q で入力した DEFERRED_CTRL_Q はまだ送られない（リクエスト数は 2 のまま）。
    // release() で応答を完了させると、キューの内容がリクエスト 2 として送られる。
    await active.send('HOLD_TEXT');
    await visible('HELD_1');
    await type('DEFERRED_CTRL_Q');
    active.pressKey('\x11');
    await active.idle(500, 1_000);
    expect(server.requests).toHaveLength(2);
    release();
    await visible('REPLY_2_DONE');
    expect(server.requests).toHaveLength(3);

    // 【補足】シナリオ 3: 画像チップだけの状態で Enter を押してもリクエストは増えない
    // （キャプション未入力では送信されない）【推測】。続けて端末サイズを 80x12 → 40x10 → 100x30 と変え、
    // 再描画後もチップが表示され続ける（入力内容が失われない）ことを確認する。
    // その後キャプションを入力して Enter → 待機中なので即送信（リクエスト 3）。
    await pasteImage();
    active.pressKey('\r');
    await active.idle(500, 1_000);
    expect(server.requests).toHaveLength(3);
    for (const [cols, rows] of [
      [80, 12],
      [40, 10],
      [100, 30],
    ]) {
      active.resize(cols, rows);
      await active.idle(250, 750);
      frames[`image-${cols}x${rows}`] = await active.viewport();
      expect(frames[`image-${cols}x${rows}`]).toMatch(/clipboard-/);
    }
    await type('FRESH_IMAGE_CAPTION');
    active.pressKey('\r');
    await visible('REPLY_3_DONE');
    // 【補足】シナリオ 4: HOLD_IMAGE（リクエスト 4）の応答を止めた状態で画像 + キャプションを入力し
    // Enter → 応答中なのでキューに入り、まだ送られない（リクエスト数 5）。releaseImage() で
    // 応答を完了させると、キューの画像付きメッセージがリクエスト 5 として送られる。
    await active.send('HOLD_IMAGE');
    await visible('HELD_4');
    await pasteImage();
    await type('QUEUED_IMAGE_CAPTION');
    active.pressKey('\r');
    await active.idle(500, 1_000);
    expect(server.requests).toHaveLength(5);
    releaseImage();
    await visible('REPLY_5_DONE');
    expect(server.requests).toHaveLength(6);

    // 【補足】最終検証: 各リクエストの最後の user メッセージに、そのとき入力したキャプションが
    // 含まれること。画像付き（3 と 5）では画像がちょうど 1 枚で、バイト列が期待どおりであること。
    // レンダラーで期待値が異なる: opentui は元の PNG をそのまま送り、ink は JPEG に変換した
    // 268 バイトの画像を送る（ハッシュ値で固定）。`as const` は配列要素をタプル型として推論させ、
    // index と caption の型を分割代入で正しく得るための指定。
    for (const [index, caption] of [
      [0, 'IDLE_CTRL_Q_甲🙂'],
      [2, 'DEFERRED_CTRL_Q'],
      [3, 'FRESH_IMAGE_CAPTION'],
      [5, 'QUEUED_IMAGE_CAPTION'],
    ] as const) {
      const messages = server.requests[index].body['messages'] as Array<{
        role: string;
        content: unknown;
      }>;
      const last = messages.filter((message) => message.role === 'user').at(-1);
      expect(JSON.stringify(last)).toContain(caption);
      if (index === 3 || index === 5) {
        const parts = last?.content as Array<{ image_url?: { url?: string } }>;
        const images = parts.flatMap((part) =>
          part.image_url?.url ? [part.image_url.url] : [],
        );
        expect(images).toHaveLength(1);
        const [prefix, base64] = images[0].split(',');
        const bytes = Buffer.from(base64, 'base64');
        expect({ prefix, length: bytes.length, hash: sha(bytes) }).toEqual(
          renderer === 'opentui'
            ? {
                prefix: 'data:image/png;base64',
                length: image.length,
                hash: sha(image),
              }
            : {
                prefix: 'data:image/jpeg;base64',
                length: 268,
                hash: '262e7d0be78165df4afc3c94a821e1ade5d151808908ffa8cc984c2029894246',
              },
        );
      }
    }
  } catch (error) {
    failure =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
  } finally {
    // 【補足】後始末: 止めたままの応答を解放（解放しないとフェイクサーバーが閉じられない）し、
    // 最終画面の記録 → セッション終了 → サーバー停止 → 一時ディレクトリ削除を順に行う。
    // 後始末の失敗も failure に追記し、途中で止めずに全ステップを試す。
    // 最後に端末出力・画面・リクエスト・結果（ソースの commit、未コミット差分やバンドルのハッシュ等、
    // どのビルドで実行した結果かを後から特定するための情報）を証跡ファイルに書き出す。
    release();
    releaseImage();
    for (const cleanup of [
      async () => {
        if (session) frames['final'] = await session.viewport();
      },
      async () => session?.close(),
      () => server.close(),
      async () => rmSync(scratch, { recursive: true, force: true }),
    ]) {
      try {
        await cleanup();
      } catch (error) {
        failure = [failure, `cleanup: ${String(error)}`]
          .filter(Boolean)
          .join('\n');
      }
    }
    if (session)
      writeFileSync(join(evidence, 'terminal.ansi'), session.output());
    json(join(evidence, 'frames.json'), frames);
    json(join(evidence, 'requests.json'), server.requests);
    json(join(evidence, 'result.json'), {
      result: failure ? 'FAIL' : 'PASS',
      failure,
      runtime,
      renderer,
      strict: renderer === 'opentui',
      source: execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
      }).trim(),
      diffSha256: sha(execFileSync('git', ['diff', 'HEAD'], { cwd: root })),
      bundleSha256: sha(readFileSync(join(root, 'dist/cli.js'))),
      fixtureSha256: sha(readFileSync(fileURLToPath(import.meta.url))),
      runtimeVersion: execFileSync(runtime, ['--version'], {
        encoding: 'utf8',
      }).trim(),
      imageSha256: sha(image),
      imageBytes: image.length,
      exit: session?.exitResult(),
      terminalUnicodeVersion: '11',
    });
  }
  if (failure) throw new Error(failure);
});
