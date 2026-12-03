/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import stripAnsi from 'strip-ansi';
import { scaledWait } from './wait.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIHandler,
  type FakeOpenAIResponse,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  TestRig,
  type,
  printDebugInfo,
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
} from '../test-helper.js';

// 【補足】このファイルの役割:
// モデルの応答がストリーミング中（ターンの途中＝mid-turn）にユーザーが何かを送信したときの挙動を検証する E2E テスト。
// 偽の OpenAI 互換サーバー（../fake-openai-server.ts）の holdAfterChunks / holdUntil 機能で、最初の応答を
// 1 チャンク送った時点で意図的に止め、「ストリーミング途中」の状態を再現してから入力を送る。検証する挙動:
// 1. /quit や素の `exit` は、応答待ちの最中でもすぐ CLI を終了させる。
// 2. スラッシュコマンドは途中では実行されず保留され、ストリーム終了後に 1 回だけ実行される。
// 3. 途中で送った通常のプロンプト（steering: 実行中のターンへの割り込み指示）に含まれる @file 参照は
//    展開され、ツール実行結果に続く次のリクエスト（continuation）に追加される。

// 【補足】`ReturnType<TestRig['runInteractive']>` は「TestRig の runInteractive メソッドの戻り値の型」
// （{ ptyProcess, promise }）を取り出す書き方。
type RigSession = ReturnType<TestRig['runInteractive']>;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Rendered by the CLI while the model stream is deliberately held open. Seeing
 * it is what proves the run is mid-stream: awaiting the fake server's handler
 * only ever holds a turn before the first byte, and a pre-first-byte turn is a
 * different CLI state from the one every case below submits into.
 *
 * 日本語
 * モデルのストリームを意図的に開いたまま止めている間に、CLI が表示する文字列。これが画面に見えることが、
 * 実行がストリーミングの途中であることの証明になる。偽サーバーの handler 内で await して止める方法では、
 * 最初のバイトを送る前にしかターンを止められない。最初のバイト前のターンは、以下の全ケースが入力を送り込む
 * 状態とは別の CLI 状態である。
 */
const HELD_MARKER = 'MID_TURN_HELD_MARKER';
// 【補足】止めた後の 2 チャンク目。これが表示されていれば「止まらずに最後まで流れた」ことになる。
const HELD_TAIL = 'MID_TURN_HELD_TAIL';
// 【補足】以下はリクエスト本文のどこに何が混入したかを追跡するための目印（カナリア）。
const NOTES_CANARY = 'MID_TURN_NOTES_CANARY_4821';
const TOOL_RESULT_CANARY = 'MID_TURN_TOOL_RESULT_CANARY_4822';
const STEER_PROMPT = 'Also fold in the notes file';
const STEER_TEXT = `@notes.txt ${STEER_PROMPT}`;
/** A project command's prompt body: proof the command ran, nothing else emits it. （プロジェクト独自コマンドのプロンプト本文。これが出ればコマンドが実行された証拠で、他からは出ない） */
const DEFERRED_CANARY = 'MID_TURN_DEFERRED_COMMAND_CANARY_4823';
const DEFERRED_INVOCATION = '/defer-probe fold the readiness hop in';

// 【補足】止めているターンを再開させる関数。テストが途中で失敗しても afterEach で必ず解放し、
// 偽サーバーの応答が永遠に止まったままにならないようにするため、モジュール変数で保持している。
let releaseHeldTurn: (() => void) | undefined;

/**
 * First-turn response that stops after one content delta and waits for the
 * test to release it.
 *
 * 日本語
 * 最初のターン用の応答。内容の差分（delta）を 1 つ送ったところで止まり、テストが解放するまで待つ。
 * 【補足】extra でツール呼び出しなどを追加できる。`Partial<T>` は T の全プロパティを省略可能にした型。
 * `let release!: ...` の `!` は「代入前に使われないことを開発者が保証する」明確な代入アサーション
 * （Promise のコンストラクタ内で代入されるが、TypeScript はそれを追跡できないため）。
 */
function heldFirstTurn(extra: Partial<FakeOpenAIResponse> = {}): {
  response: FakeOpenAIResponse;
  release: () => void;
} {
  let release!: () => void;
  const holdUntil = new Promise<void>((resolve) => {
    release = () => {
      releaseHeldTurn = undefined;
      resolve();
    };
  });
  releaseHeldTurn = release;
  return {
    release,
    response: {
      ...extra,
      contentChunks: [HELD_MARKER, HELD_TAIL],
      holdAfterChunks: 1,
      holdUntil,
    },
  };
}

describe('Mid-turn submit', () => {
  let rig: TestRig;
  let fakeServer: FakeOpenAIServer | undefined;
  let restoreNoProxy: () => void;

  beforeEach(() => {
    rig = new TestRig();
    restoreNoProxy = applyContainerSandboxNoProxy();
  });

  afterEach(async () => {
    releaseHeldTurn?.();
    releaseHeldTurn = undefined;
    await fakeServer?.close();
    fakeServer = undefined;
    restoreNoProxy();
    await rig.cleanup();
  });

  // 【補足】自動メモリやフォローアップ提案を無効にし、偽サーバーへの余計なリクエストが混ざらないようにする
  // （リクエスト数を厳密に数えるケースがあるため）。
  async function rigSetup(dirName: string): Promise<void> {
    await rig.setup(dirName, {
      settings: {
        memory: {
          enableManagedAutoMemory: false,
          enableManagedAutoDream: false,
        },
        ui: {
          enableFollowupSuggestions: false,
        },
        security: {
          auth: {
            selectedType: 'openai',
          },
        },
      },
    });
  }

  /**
   * Starts the scripted server and pins the language the CLI child renders in:
   * every readiness and behaviour match below is an English UI string, and both
   * boot helpers spawn from `process.env` with no per-run override (the cron
   * suite pins the same variable for its sessions).
   *
   * 日本語
   * 台本どおりに応答する偽サーバーを起動し、CLI の子プロセスが表示する言語を固定する。以下で使う
   * 起動完了・挙動の判定はすべて英語の UI 文字列であり、どちらの起動ヘルパーも実行ごとの上書きなしに
   * `process.env` から子プロセスを起動するため（cron のテスト群も同じ変数をセッションに固定している）。
   */
  async function startHeldServer(
    handler: FakeOpenAIHandler,
  ): Promise<FakeOpenAIServer> {
    process.env['QWEN_CODE_LANG'] = 'en';
    fakeServer = await startFakeOpenAIServer(handler, fakeServerHostOptions());
    return fakeServer;
  }

  function cliArgs(server: FakeOpenAIServer): string[] {
    return [
      '--auth-type',
      'openai',
      '--openai-api-key',
      'fake-key',
      '--openai-base-url',
      server.baseUrl,
      '--model',
      'fake-model',
    ];
  }

  // 【補足】偽サーバーを起動し、CLI をそこに向けて対話モードで起動、入力プロンプトが出るまで待つ。
  async function bootCli(handler: FakeOpenAIHandler): Promise<RigSession> {
    const server = await startHeldServer(handler);
    const session = rig.runInteractive(...cliArgs(server));

    const isReady = await rig.waitForText('Type your message', 30_000);
    if (!isReady) {
      printDebugInfo(rig, rig._interactiveOutput, { isReady });
    }
    expect(isReady, 'CLI did not start up in interactive mode').toBe(true);
    return session;
  }

  /**
   * Opens a turn and waits until the held delta is on screen — the state every
   * case submits into.
   *
   * 日本語
   * ターンを開始し、止められた差分（HELD_MARKER）が画面に出るまで待つ。各ケースはこの状態に対して入力を送る。
   * 【補足】引数の `{ ptyProcess }: RigSession` は分割代入で、渡されたオブジェクトから ptyProcess だけを取り出す。
   */
  async function submitUntilMidTurn({ ptyProcess }: RigSession) {
    await type(ptyProcess, 'Start the review.');
    await type(ptyProcess, '\r');
    const midTurn = await rig.waitForText(HELD_MARKER, 30_000);
    if (!midTurn) {
      printDebugInfo(rig, rig._interactiveOutput, { midTurn });
    }
    expect(
      midTurn,
      'Held response never reached the screen, so the turn is not mid-stream',
    ).toBe(true);
  }

  /**
   * Everything the CLI has sent the model so far, as one haystack. Whether a
   * submission ran is read from request bodies rather than screen text: OpenTUI
   * repaints by diffing cells, so text a user can plainly see may never reach
   * the byte stream as a contiguous run.
   *
   * 日本語
   * CLI がここまでにモデルへ送ったすべての内容を、1 つの検索対象文字列にまとめる。入力が実行されたかどうかは
   * 画面のテキストではなくリクエスト本文から読み取る。OpenTUI はセルの差分で再描画するので、ユーザーには
   * はっきり見えている文字列でも、バイトストリーム上では連続した形で現れないことがあるため。
   */
  function requestBodies(): string {
    return fakeServer!.requests
      .map((request) => JSON.stringify(request.body))
      .join('\n');
  }

  // 【補足】指定の断片がリクエスト本文に現れるまで 200ms 間隔で待つ。待ち時間は scaledWait（./wait.ts）で
  // CI 環境では倍率がかかる。見つからなければ false を返す（例外は投げない）。
  async function waitForRequestBody(fragment: string): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < scaledWait(30_000)) {
      if (requestBodies().includes(fragment)) return true;
      await sleep(200);
    }
    return false;
  }

  // 【補足】ストリームを止めたままの状態で、CLI が 30 秒以内に終了コード 0 で終了したことを検証する。
  // 「プロセス終了」と「30 秒後に null で resolve」を競わせ、null ならタイムアウトと判断する。
  async function expectExitMidHold(
    { promise }: RigSession,
    label: string,
  ): Promise<void> {
    const exited = await Promise.race([
      promise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 30_000)),
    ]);
    if (!exited) {
      printDebugInfo(rig, rig._interactiveOutput, { exited });
    }
    expect(exited, `${label} did not exit while the stream was held`).toEqual(
      expect.objectContaining({ exitCode: 0 }),
    );
  }

  // 【補足】ストリーミング途中でも /quit で即終了でき、止めた応答の残り（HELD_TAIL）は表示されないこと。
  // 応答の完了を待ってからしか終了できないと、モデルが詰まったときにユーザーが CLI を抜けられなくなる。
  it('exits on /quit while the response stream is held mid-turn', async () => {
    await rigSetup('mid-turn-quit');
    const held = heldFirstTurn();
    const session = await bootCli(() => held.response);
    await submitUntilMidTurn(session);

    await type(session.ptyProcess, '/quit');
    await type(session.ptyProcess, '\r');

    await expectExitMidHold(session, '/quit');
    expect(stripAnsi(rig._interactiveOutput)).not.toContain(HELD_TAIL);
    held.release();
  });

  // 【補足】スラッシュなしの `exit` でも、途中で終了できること。かつ、それがプロンプト文としてモデルに
  // 送られていない（リクエストは最初の 1 件のまま）ことを確認する。
  it('exits on a bare quit token while the response stream is held mid-turn', async () => {
    await rigSetup('mid-turn-bare-exit');
    const held = heldFirstTurn();
    const session = await bootCli(() => held.response);
    await submitUntilMidTurn(session);

    // No leading slash: `exit` has to be recognised as a quit before it can
    // reach the model as prompt text.
    // 先頭のスラッシュなし。`exit` は、プロンプト文としてモデルに届く前に終了指示として認識されなければならない。
    await type(session.ptyProcess, 'exit');
    await type(session.ptyProcess, '\r');

    await expectExitMidHold(session, 'bare exit');
    expect(fakeServer!.requests).toHaveLength(1);
    expect(stripAnsi(rig._interactiveOutput)).not.toContain(HELD_TAIL);
    held.release();
  });

  // 【補足】ストリーミング途中に送ったスラッシュコマンドは、その場では実行されず保留され、
  // ストリーム終了後に（入力文そのものではなく）コマンドとして 1 回だけ実行されることを確認する。
  // .qwen/commands/defer-probe.md はプロジェクト独自のカスタムコマンド定義（Markdown + front matter）。
  // 本文の {{args}} はコマンドの引数に置き換えられ、そのままプロンプトとしてモデルに送られる。
  it('holds a slash command back mid-turn and runs it once the stream ends', async () => {
    await rigSetup('mid-turn-deferred-command');
    rig.mkdir('.qwen/commands');
    rig.createFile(
      '.qwen/commands/defer-probe.md',
      `---\ndescription: Deferred command probe\n---\n${DEFERRED_CANARY} {{args}}\n`,
    );
    const held = heldFirstTurn();
    const session = await bootCli(({ requestIndex }) =>
      requestIndex === 0 ? held.response : { content: 'MID_TURN_DEFER_DONE' },
    );
    await submitUntilMidTurn(session);

    await type(session.ptyProcess, DEFERRED_INVOCATION);
    await type(session.ptyProcess, '\r');
    // No second request may open while the held turn is still in flight. This
    // is not the gate: a submission that skipped it would be steered into the
    // same turn and would leave this assertion untouched too (measured). The
    // gate's verdict is pinned in the app-shell units; what this case adds is
    // the drain half below.
    //
    // 日本語
    // 止めているターンがまだ実行中の間は、2 つ目のリクエストが開かれてはならない。ただし、これは保留の判定
    // （ゲート）そのものの検査ではない。ゲートを素通りした入力は同じターンへの割り込み（steering）として扱われ、
    // その場合もこのアサーションには影響しない（実測済み）。ゲートの判定は app-shell のユニットテストで固定済みで、
    // このケースが追加で確認するのは下の「保留分を後で流す（drain）」側である。
    await sleep(3000);
    expect(
      requestBodies(),
      'A second request opened while the held turn was still in flight',
    ).not.toContain(DEFERRED_CANARY);

    held.release();
    const drained = await waitForRequestBody(DEFERRED_CANARY);
    if (!drained) {
      printDebugInfo(rig, rig._interactiveOutput, { drained });
    }
    expect(drained, 'The held-back slash command never ran').toBe(true);
    // It ran as a command: the prompt body the registry expands from the command
    // file, in a single extra turn, never the typed invocation as prompt text.
    // コマンドとして実行されたこと: コマンド登録機構がコマンドファイルから展開したプロンプト本文が、
    // 追加の 1 ターンだけで送られており、入力した呼び出し文（/defer-probe ...）がそのままプロンプトとして
    // 送られてはいないこと。
    expect(fakeServer!.requests).toHaveLength(2);
    expect(JSON.stringify(fakeServer!.requests[1].body)).toContain(
      'fold the readiness hop in',
    );
    expect(requestBodies()).not.toContain(DEFERRED_INVOCATION);

    session.ptyProcess.kill();
    await session.promise;
  });

  // 【補足】最初のターンは read_file のツール呼び出しを含み、途中で止まる。その間にユーザーが
  // "@notes.txt Also fold in ..." を送ると、それは割り込み指示（steering）として扱われ、
  // ツール結果を送り返す 2 回目のリクエスト（continuation）に、@notes.txt の中身を展開した形で
  // 追加されることを確認する。最初のリクエストには混入しないこと、展開されずに送られていないことも検査する。
  it('expands a steered @file mention into the tool continuation request', async () => {
    await rigSetup('mid-turn-steered-file');
    const toolFile = rig.createFile('tool-result.txt', TOOL_RESULT_CANARY);
    rig.createFile('notes.txt', NOTES_CANARY);
    const held = heldFirstTurn({
      toolCalls: [fakeToolCall('read_file', { file_path: toolFile })],
    });
    const session = await bootCli(({ requestIndex }) =>
      requestIndex === 0 ? held.response : { content: 'MID_TURN_STEER_DONE' },
    );
    await submitUntilMidTurn(session);

    // Typed while the first turn still streams: this mention can only reach the
    // model through the steering hop, never through the composer.
    // 最初のターンがまだストリーミング中に入力する。このため、この @ 参照がモデルに届く経路は
    // 割り込み（steering）経由しかなく、通常の入力欄（composer）からの送信経路は通らない。
    await type(session.ptyProcess, STEER_TEXT);
    await type(session.ptyProcess, '\r');
    held.release();

    const done = await rig.waitForText('MID_TURN_STEER_DONE', 30_000);
    if (!done) {
      printDebugInfo(rig, rig._interactiveOutput, { done });
    }
    expect(done, 'Tool continuation never completed').toBe(true);
    expect(fakeServer!.requests).toHaveLength(2);

    const [firstBody, continuationBody] = fakeServer!.requests.map((request) =>
      JSON.stringify(request.body),
    );
    expect(
      firstBody,
      'The steered mention leaked into the request that opened the turn',
    ).not.toContain(NOTES_CANARY);
    expect(continuationBody).toContain(TOOL_RESULT_CANARY);
    expect(continuationBody).toContain(STEER_PROMPT);
    expect(
      continuationBody,
      'Steered @file reached the model unexpanded, so its content never did',
    ).toContain(NOTES_CANARY);

    session.ptyProcess.kill();
    await session.promise;
  });
});
