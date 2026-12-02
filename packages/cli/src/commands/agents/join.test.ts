/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen agents join <link>` の実装（./join.ts）の単体テスト。
// - runAgentsJoin(): ローカルデーモン（qwen serve）の POST /workspaces/<cwd>/agent/hosts/connect を
//   呼び、応答に応じて標準出力/標準エラーへ案内を出し、終了コード（0/1）を返す関数。
// - readHiddenLine(): 登録用トークン（enrollment token）を画面に表示せずに TTY から読む関数。
// fetch・環境変数・入出力はすべて JoinDeps 経由で差し替え可能（依存性注入）なので、
// 実ネットワークや実端末を使わずに、成功・保存失敗・タイムアウト・切断などの分岐を検証できる。
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import {
  readHiddenLine,
  runAgentsJoin,
  type HiddenInput,
  type JoinDeps,
} from './join.js';

// 【補足】テスト用の JoinDeps を組み立てるヘルパー。既定では fetch が「接続成功・providers 2 件」を返し、
// 環境変数に前後空白付きのトークンを置く（トリムされることの確認にも使う）。
// out/err は配列に溜めて後から内容を検証する。`Partial<JoinDeps>` は全プロパティを省略可能にした型で、
// 各テストは必要な依存だけを上書きできる（Java の Builder で一部だけ設定するイメージ）。
function deps(overrides: Partial<JoinDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const value: JoinDeps = {
    fetch: vi.fn(async () =>
      Response.json({ connected: true, providers: ['qwen', 'claude'] }),
    ) as unknown as typeof fetch,
    env: { QWEN_AGENT_HOST_ENROLLMENT_TOKEN: ' join-token ' },
    cwd: '/work/repo',
    promptToken: vi.fn(async () => undefined),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ...overrides,
  };
  return { value, out, err };
}

it('waits long enough for a join whose save waits on its lock', async () => {
  // Two program probes, enrollment, up to three heartbeats (10 s each) and a
  // save that can wait about 13.5 s: past that the join is reported failed
  // with the token already spent.
  // プログラムの確認が2回、登録、各回10秒で最大3回のハートビート、約13.5秒待つことがある保存を見込む。
  // この時間を過ぎると、トークンを消費した状態で参加失敗と報告される。

  // 【補足】AbortSignal.timeout をスパイし、90 秒のタイムアウトシグナルが作られ、
  // それがそのまま fetch の signal に渡されていることを確認する。スパイは finally で必ず元に戻す。
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  try {
    const { value } = deps();

    await runAgentsJoin(
      { link: 'https://hub.example:4170/join/ws_1', 'allow-http': false },
      value,
    );

    expect(timeout).toHaveBeenCalledWith(90_000);
    const [, init] = vi.mocked(value.fetch).mock.calls[0]!;
    expect(init?.signal).toBe(timeout.mock.results[0]?.value);
  } finally {
    timeout.mockRestore();
  }
});

// 【補足】正常系: リンクを serverUrl と workspaceId に分解し、cwd を URL エンコードしたパスへ POST すること、
// QWEN_SERVER_TOKEN がデーモン認証用の Bearer ヘッダーになること、トークンの前後空白が除かれることを検証する。
it('asks the local daemon to connect with the link and token', async () => {
  const { value, out } = deps({
    env: {
      QWEN_AGENT_HOST_ENROLLMENT_TOKEN: ' join-token ',
      QWEN_SERVER_TOKEN: 'daemon-token',
    },
  });

  const code = await runAgentsJoin(
    { link: 'https://hub.example:4170/join/ws_1', 'allow-http': false },
    value,
  );

  expect(code).toBe(0);
  const [url, init] = vi.mocked(value.fetch).mock.calls[0]!;
  expect(url).toBe(
    'http://127.0.0.1:4170/workspaces/%2Fwork%2Frepo/agent/hosts/connect',
  );
  expect(init?.headers).toMatchObject({
    authorization: 'Bearer daemon-token',
  });
  expect(JSON.parse(init?.body as string)).toEqual({
    serverUrl: 'https://hub.example:4170',
    workspaceId: 'ws_1',
    enrollmentToken: 'join-token',
    allowHttp: false,
  });
  expect(out.join('\n')).toContain('qwen, claude');
  // No `saved` field, as from an older daemon: it always claimed the save.
  // 旧版のデーモンは saved フィールドを返さず、常に保存済みとしていた。
  expect(out.join('\n')).toContain('The daemon reconnects after restarts.');
});

// 【補足】以下の数件は「接続はできたが保存（saved）に失敗した」応答の扱いを検証する。
// 終了コードは 0 のまま警告だけを stderr に出し、recorded の値によって再実行を勧めるかどうかを切り替える。
it('warns, and still succeeds, when the daemon could not save the connection', async () => {
  const { value, out, err } = deps({
    fetch: vi.fn(async () =>
      Response.json({
        connected: true,
        saved: false,
        saveError: 'Lock file is already being held',
        providers: ['qwen'],
      }),
    ) as unknown as typeof fetch,
  });

  const code = await runAgentsJoin(
    { link: 'https://hub.example:4170/join/ws_1', 'allow-http': false },
    value,
  );

  // The token is spent; a failure exit would invite a rerun with it.
  // この時点でトークンは使用済みなので、失敗を示す終了コードを返すと同じトークンでの再実行を促してしまう。
  expect(code).toBe(0);
  expect(out.join('\n')).toContain('Joined https://hub.example:4170');
  expect(out.join('\n')).not.toContain('reconnects after restarts');
  // No `recorded`, as from an older daemon: unknown, so no rerun advice —
  // a released daemon would abort the live connection and refuse the rerun.
  // 旧版のデーモンのように recorded がなければ、記録できたかは不明。
  // リリース済みのデーモンでは再実行すると現在の接続が切れて再参加を拒まれるので、再実行を勧めない。
  expect(err).toEqual([
    'Warning: the daemon could not save this connection, so it will not reconnect after a restart or a workspace reload: Lock file is already being held',
  ]);
});

it('says "no detail" when the daemon gives no reason for the failed save', async () => {
  const { value, err } = deps({
    fetch: vi.fn(async () =>
      Response.json({ connected: true, saved: false, saveError: '' }),
    ) as unknown as typeof fetch,
  });

  await runAgentsJoin(
    { link: 'https://hub.example:4170/join/ws_1', 'allow-http': false },
    value,
  );

  expect(err).toEqual([
    'Warning: the daemon could not save this connection, so it will not reconnect after a restart or a workspace reload: no detail',
  ]);
});

it('does not advise a rerun when the credential did not record the join', async () => {
  // A re-join whose record write failed: its rerun would be refused, so
  // the warning must not send the operator into it.
  // 再参加時に記録の書き込みに失敗すると、次の再実行は拒否される。
  // この警告で再実行を促さないようにする。
  const { value, err } = deps({
    fetch: vi.fn(async () =>
      Response.json({
        connected: true,
        saved: false,
        recorded: false,
        saveError: 'ENOSPC: no space left on device',
      }),
    ) as unknown as typeof fetch,
  });

  const code = await runAgentsJoin(
    { link: 'https://hub.example:4170/join/ws_1', 'allow-http': false },
    value,
  );

  expect(code).toBe(0);
  expect(err).toEqual([
    'Warning: the daemon could not save this connection, so it will not reconnect after a restart or a workspace reload: ENOSPC: no space left on device',
  ]);
});

it('advises a rerun when the daemon says the credential recorded the join', async () => {
  const { value, err } = deps({
    fetch: vi.fn(async () =>
      Response.json({
        connected: true,
        saved: false,
        recorded: true,
        saveError: 'Lock file is already being held',
      }),
    ) as unknown as typeof fetch,
  });

  const code = await runAgentsJoin(
    { link: 'https://hub.example:4170/join/ws_1', 'allow-http': false },
    value,
  );

  // The same command again keeps the connection and retries the save.
  // 同じコマンドを再実行すると接続を維持したまま保存をやり直す。
  expect(code).toBe(0);
  expect(err).toEqual([
    'Warning: the daemon could not save this connection, so it will not reconnect after a restart or a workspace reload: Lock file is already being held. Run the same command again to save it.',
  ]);
});

// 【補足】エラーステータス（502）で本文が JSON の null の場合でも、プロパティ参照で例外を出さず
// 「Join failed (502)」として終了コード 1 を返すことを確認する。
it('reports a JSON null answer as a failed join rather than crashing', async () => {
  const { value, err } = deps({
    fetch: vi.fn(
      async () => new Response('null', { status: 502 }),
    ) as unknown as typeof fetch,
  });

  const code = await runAgentsJoin(
    { link: 'https://hub.example:4170/join/ws_1', 'allow-http': false },
    value,
  );

  expect(code).toBe(1);
  expect(err.join('\n')).toContain('Join failed (502)');
});

// 【補足】ECONNREFUSED（接続拒否）はデーモン未起動を意味するので、要求は届いていない。
// その場合は代わりに `qwen serve --join ...` で起動する案内を出し、http リンクなら
// --agent-host-allow-http も付けることを確認する。
it('points at `qwen serve --join` when no daemon is running', async () => {
  const { value, err } = deps({
    fetch: vi.fn(async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), {
          code: 'ECONNREFUSED',
        }),
      });
    }) as unknown as typeof fetch,
  });

  const code = await runAgentsJoin(
    { link: 'http://10.0.0.2:4170/join/ws_1', 'allow-http': true },
    value,
  );

  expect(code).toBe(1);
  expect(err.join('\n')).toContain(
    'qwen serve --join http://10.0.0.2:4170/join/ws_1 --agent-host-allow-http',
  );
});

// 【補足】it.each によるパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
// タイムアウト、送信後の切断（ECONNRESET / UND_ERR_SOCKET / EPIPE）、本文読み取り中のタイムアウト、
// JSON でない本文、JSON null、connected のない応答など、「要求はデーモンに届いた可能性がある」ケースを並べ、
// どれも「参加がまだ完了するかもしれない」という案内になり、未起動扱いや Join failed にならないことを検証する。
// `as const` は配列をタプル型として固定し、各行の要素の型を正確に推論させるため。
it.each([
  [
    'does not answer in time',
    () => {
      throw new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      );
    },
  ],
  [
    'drops the connection after the request',
    () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('socket hang up'), {
          code: 'ECONNRESET',
        }),
      });
    },
  ],
  [
    'closes the connection after the request',
    () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('other side closed'), {
          code: 'UND_ERR_SOCKET',
        }),
      });
    },
  ],
  [
    'stops reading the request',
    () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
      });
    },
  ],
  [
    'does not finish sending the answer',
    () =>
      ({
        ok: true,
        status: 200,
        json: async () => {
          throw new DOMException('timed out', 'TimeoutError');
        },
      }) as unknown as Response,
  ],
  [
    'answers 200 with a body that is not JSON',
    () =>
      ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected end of JSON input');
        },
      }) as unknown as Response,
  ],
  ['answers 200 with JSON null', () => new Response('null', { status: 200 })],
  [
    'answers 200 without saying it connected',
    () => Response.json({ providers: ['qwen'] }),
  ],
] as const)(
  'says the join may still complete when the daemon %s',
  async (_label, answer) => {
    // Not "no daemon": it took the request, and may have spent the token.
    // デーモンは要求を受け取っており、トークンを消費した可能性がある。
    // 「デーモンがいない」場合とは区別する。
    const { value, err } = deps({
      fetch: vi.fn(async () => answer()) as unknown as typeof fetch,
    });

    const code = await runAgentsJoin(
      { link: 'http://10.0.0.2:4170/join/ws_1', 'allow-http': true },
      value,
    );

    expect(code).toBe(1);
    expect(err.join('\n')).toContain('the join may still complete');
    // No usable answer arrived: whether the daemon recorded the token is
    // unknowable, so the hint names the branches instead of promising the
    // rerun goes on (on a released daemon it tears the connection down).
    // 有効な応答が届かなければ、デーモンがトークンを記録したかは判断できない。
    // リリース済みのデーモンでは再実行すると接続が切れるため、続行を約束する案内を避け、両方の場合を説明する。
    expect(err.join('\n')).toContain(
      "if the daemon recorded this join's token",
    );
    expect(err.join('\n')).toContain('the same command again goes on with it');
    expect(err.join('\n')).not.toContain('it picks up what the first run did');
    expect(err.join('\n')).not.toContain('No running qwen serve daemon');
    expect(err.join('\n')).not.toContain('Join failed');
    expect(err.join('\n')).not.toContain('qwen serve --join');
  },
);

// 【補足】200 応答の本文読み取りで失敗したとき、SyntaxError（JSON でない）なら「確認せずに応答した」、
// TimeoutError なら「応答を最後まで返さなかった」と、原因に応じて文言を使い分けることを確認する。
it.each([
  [
    'an answer that is not JSON',
    () => new SyntaxError('Unexpected end of JSON input'),
    'answered without confirming the join',
  ],
  [
    'an answer cut off by a timeout',
    () => new DOMException('timed out', 'TimeoutError'),
    'did not finish answering',
  ],
] as const)('tells %s apart', async (_label, failure, phrase) => {
  const { value, err } = deps({
    fetch: vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => {
            throw failure();
          },
        }) as unknown as Response,
    ) as unknown as typeof fetch,
  });

  await runAgentsJoin(
    { link: 'https://hub.example:4170/join/ws_1', 'allow-http': false },
    value,
  );

  expect(err.join('\n')).toContain(phrase);
});

// 【補足】環境変数にトークンが無ければ promptToken で 1 回だけ対話入力を求め、それでも得られなければ
// fetch を呼ばずに終了コード 1 で終わり、環境変数名を案内することを検証する。
it('prompts for the token when the environment has none, and refuses without one', async () => {
  const promptToken = vi.fn(async () => undefined);
  const { value, err } = deps({ env: {}, promptToken });

  expect(
    await runAgentsJoin({ link: 'https://hub.example/join/ws_1' }, value),
  ).toBe(1);
  expect(promptToken).toHaveBeenCalledOnce();
  expect(value.fetch).not.toHaveBeenCalled();
  expect(err.join('\n')).toContain('QWEN_AGENT_HOST_ENROLLMENT_TOKEN');
});

// 【補足】デーモンが 400 と error メッセージを返したらその理由を表示すること、
// 参加リンクとして解析できない文字列なら終了コード 1 になることを確認する。
it('reports the daemon’s refusal and a malformed link', async () => {
  const { value, err } = deps({
    fetch: vi.fn(async () =>
      Response.json(
        { error: 'Invalid or expired Agent Host enrollment token.' },
        { status: 400 },
      ),
    ) as unknown as typeof fetch,
  });

  expect(
    await runAgentsJoin({ link: 'https://hub.example/join/ws_1' }, value),
  ).toBe(1);
  expect(err.join('\n')).toContain('expired');

  expect(await runAgentsJoin({ link: 'not a link' }, value)).toBe(1);
});

// 【補足】readHiddenLine 用の偽 TTY。EventEmitter で 'data' イベントを発火させてキー入力を模倣し、
// setRawMode の呼び出し履歴を modes に記録する。type() は文字列を Buffer にしてイベントを送る。
function fakeTty(isTTY = true) {
  const emitter = new EventEmitter();
  const modes: boolean[] = [];
  const input: HiddenInput = {
    isTTY,
    isRaw: false,
    setRawMode: (raw) => modes.push(raw),
    on: (event, listener) => emitter.on(event, listener),
    off: (event, listener) => emitter.off(event, listener),
    resume: () => undefined,
    pause: () => undefined,
  };
  const type = (text: string) => emitter.emit('data', Buffer.from(text));
  return { input, modes, type, emitter };
}

it('reads the enrollment token without echoing it', async () => {
  const { input, modes, type, emitter } = fakeTty();
  const written: string[] = [];

  // 【補足】'x' の直後の \u007f は Backspace（DEL）なので 'x' が消え、'\r'（Enter）で入力が確定する。
  // 期待値は 'abcd'。テスト後に 'data' リスナーが残っていない（リークしない）ことも確認する。
  const answer = readHiddenLine('Token: ', input, (text) => written.push(text));
  type('ab');
  type('x\u007fc');
  type('d\r');

  await expect(answer).resolves.toBe('abcd');
  // Raw mode on for the prompt, restored after; only the prompt and the
  // closing newline are written, never the typed characters.
  // プロンプトの間だけ端末を raw モードにして、読み取り後に戻す。
  // 書き出すのはプロンプトと末尾の改行だけで、入力文字は表示しない。
  expect(modes).toEqual([true, false]);
  expect(written).toEqual(['Token: ', '\n']);
  expect(emitter.listenerCount('data')).toBe(0);
});

it('drops whole escape sequences instead of their printable tails', async () => {
  const keys = fakeTty();
  const typed = readHiddenLine('Token: ', keys.input, () => undefined);
  // Arrow keys, Delete and an SS3 Home key between real characters.
  // 通常の文字の間に矢印キー、Delete、SS3 形式の Home キーを挟む。
  keys.type('tok\u001b[A\u001b[D\u001b[3~\u001bOHen\r');
  await expect(typed).resolves.toBe('token');

  // Bracketed paste keeps the pasted text and drops both markers.
  // ブラケットペーストでは貼り付けたテキストを残し、開始と終了を示すマーカーを取り除く。
  const paste = fakeTty();
  const pasted = readHiddenLine('Token: ', paste.input, () => undefined);
  paste.type('\u001b[200~abc\u001b[201~\r');
  await expect(pasted).resolves.toBe('abc');
});

// 【補足】\u0003 は Ctrl+C。入力途中でも undefined（キャンセル）で解決し、raw モードを戻すこと、
// TTY でない入力（パイプ等）では raw モードに触れずに即 undefined を返すことを検証する。
it('cancels the hidden prompt on Ctrl+C and skips it without a TTY', async () => {
  const tty = fakeTty();
  const cancelled = readHiddenLine('Token: ', tty.input, () => undefined);
  tty.type('secr\u0003');
  await expect(cancelled).resolves.toBeUndefined();
  expect(tty.modes).toEqual([true, false]);

  const piped = fakeTty(false);
  await expect(
    readHiddenLine('Token: ', piped.input, () => undefined),
  ).resolves.toBeUndefined();
  expect(piped.modes).toEqual([]);
});
