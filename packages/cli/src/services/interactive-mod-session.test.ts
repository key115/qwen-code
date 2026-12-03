/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { LoadedSettings } from '../config/settings.js';
import {
  ENGINE_NODE,
  type ModRenderElement,
  type ModBandInput,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import type { ModTerminalHost } from './mod-session.js';
import {
  createInteractiveModSession,
  getInteractiveModSession,
  type InteractiveModSession,
} from './interactive-mod-session.js';

// 【補足】このファイルの役割: ./interactive-mod-session.ts の単体テスト。InteractiveModSession は、
// 対話モード（ターミナル UI）で Mods（ユーザーが追加できる拡張: スラッシュコマンド、プロンプトフック、
// UI の「バンド」領域の描画など）を動かす本体 ModSession（./mod-session.ts）を包み、
// 起動完了の待ち合わせ・ログのバッファリング・描画の購読・close 後の無効化を担う「所有者（owner）」。
// packages/cli/src/llm.tsx の起動処理や ui/hooks/use-llm-stream.ts などから使われる。
// ここでは ModSession を偽物（runtime）に差し替え、所有者側のライフサイクル管理だけを検証する。
//
// 【補足】vi.hoisted でモック関数を先に作り、vi.mock で mod-session.js の ModSession.create を差し替える。
// ModSession.create の第 3 引数がターミナルとのやり取り用の host（ModTerminalHost）なので、
// テストでは mocks.create.mock.lastCall![2] で取り出して、Mod 側からの呼び出し（log/draw 等）を模擬する。

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('./mod-session.js', () => ({ ModSession: { create: mocks.create } }));

describe('interactive Mod owner', () => {
  const owners: InteractiveModSession[] = [];
  const settings = {
    merged: { experimental: { mods: true } },
  } as LoadedSettings;

  // 【補足】対話モードの Config と、ModSession の偽物（runtime）を用意して所有者を 1 つ作るヘルパー。
  // runtime.submitPrompt は受け取った文字列に '!' を付けて返す（Mod がプロンプトを書き換えたことを模擬）。
  function setup() {
    const config = {
      isInteractive: () => true,
      getSessionId: vi.fn(() => 'old'),
    } as unknown as Config;
    const runtime = {
      initialize: vi.fn().mockResolvedValue(undefined),
      loadCommands: vi.fn().mockResolvedValue([]),
      flushLogs: vi.fn(),
      syncSession: vi.fn().mockResolvedValue(undefined),
      setRenderInput: vi.fn(),
      submitPrompt: vi.fn(async (text: string) => ({ text: `${text}!` })),
      close: vi.fn().mockResolvedValue(undefined),
    };
    mocks.create.mockReturnValue(runtime);
    const owner = createInteractiveModSession(config, settings)!;
    owners.push(owner);
    const host = mocks.create.mock.lastCall![2] as ModTerminalHost;
    return { config, runtime, owner, host };
  }

  // 【補足】作った所有者をすべて close し、モジュール内の Config→所有者 の対応表（WeakMap）を後片付けする。
  afterEach(async () => {
    await Promise.all(owners.splice(0).map((owner) => owner.close()));
    vi.resetAllMocks();
  });

  // 【補足】所有者が作られる条件と、Config ごとに 1 つだけであること:
  // - experimental.mods が無効、または非対話モードなら作らない（undefined）
  // - 表示言語の翻訳（displayLanguage）だけでも作られる（翻訳機能は内部で Mod として動くため）
  // - 同じ Config で再度呼ぶと既存の所有者を返し、Config が違えば別の所有者になる
  // - close すると getInteractiveModSession からも外れる
  it('creates one opt-in owner per exact interactive Config', async () => {
    expect(
      createInteractiveModSession(
        {} as Config,
        { merged: {} } as LoadedSettings,
      ),
    ).toBeUndefined();
    expect(
      createInteractiveModSession(
        { isInteractive: () => false } as Config,
        settings,
      ),
    ).toBeUndefined();
    expect(mocks.create).not.toHaveBeenCalled();
    // The display translation alone starts them.
    // 表示言語の翻訳が設定されているだけでも Mods は起動する。
    mocks.create.mockReturnValueOnce({ close: vi.fn() });
    const translated = createInteractiveModSession(
      { isInteractive: () => true } as Config,
      { merged: { general: { displayLanguage: 'zh-CN' } } } as LoadedSettings,
    );
    expect(translated).toBeDefined();
    await translated!.close();
    const first = setup();
    expect(createInteractiveModSession(first.config, settings)).toBe(
      first.owner,
    );
    const second = setup();
    expect(getInteractiveModSession(first.config)).toBe(first.owner);
    expect(getInteractiveModSession(second.config)).toBe(second.owner);
    expect(getInteractiveModSession({} as Config)).toBeUndefined();
    await first.owner.close();
    expect(getInteractiveModSession(first.config)).toBeUndefined();
    expect(getInteractiveModSession(second.config)).toBe(second.owner);
  });

  // 【補足】スラッシュコマンドの読み込み（loadCommands）は、所有者が initialize されるまで待たされること。
  // 待っている間に読み込み側の AbortSignal が中断されたら、その呼び出しだけがエラーで終わり、
  // Mods 自体の初期化は 1 回だけ行われる（initialize を並行で 2 回呼んでも 1 回）。
  // runtime に渡る AbortSignal は「所有者の寿命」を表し、close で中断されることも確認する。
  it('holds command discovery until config startup and survives loader refresh cancellation', async () => {
    const { owner, runtime } = setup();
    const loader = new AbortController();
    const abandoned = owner.loadCommands(loader.signal);
    const rejected = abandoned.catch((error: unknown) => error);
    await Promise.resolve();
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(runtime.loadCommands).not.toHaveBeenCalled();
    loader.abort();
    await Promise.all([owner.initialize(), owner.initialize()]);
    expect(await rejected).toBeInstanceOf(Error);
    await owner.loadCommands(new AbortController().signal);
    expect(runtime.initialize).toHaveBeenCalledOnce();
    const lifetime = runtime.initialize.mock.calls[0][0] as AbortSignal;
    expect(lifetime.aborted).toBe(false);
    expect(runtime.loadCommands).toHaveBeenCalledExactlyOnceWith(lifetime);
    await owner.close();
    expect(lifetime.aborted).toBe(true);
  });

  // 【補足】初期化に失敗したら、その失敗を保持し続ける: 再度 initialize しても再試行せず同じエラー、
  // コマンドも公開しない。失敗はログに 1 回だけ表示される（利用者が原因に気づけるように）。
  it('retains a visible startup failure and never exposes commands after it', async () => {
    const { owner, runtime } = setup();
    const logs = vi.fn();
    owner.subscribe(logs);
    runtime.initialize.mockRejectedValue(new Error('tool.call is unsupported'));
    await expect(owner.initialize()).rejects.toThrow('tool.call');
    await expect(
      owner.loadCommands(new AbortController().signal),
    ).rejects.toThrow('tool.call');
    await expect(owner.initialize()).rejects.toThrow('tool.call');
    expect(runtime.initialize).toHaveBeenCalledOnce();
    expect(runtime.loadCommands).not.toHaveBeenCalled();
    expect(logs).toHaveBeenCalledExactlyOnceWith(
      'Mods failed to initialize: Error: tool.call is unsupported',
    );
  });

  // 【補足】Mods の起動前にホスト側（例: 会話履歴の復元）が失敗した場合 failStartup でその失敗を伝え、
  // 待機中のコマンド読み込みと ready、以降の initialize をすべて同じエラーで失敗させる（Mods は起動しない）。
  // 所有者自体は登録されたまま残る。
  it('rejects pending discovery permanently when the host fails before Mod startup', async () => {
    const { config, owner, runtime } = setup();
    const error = new Error('Transcript restore failed');
    const commands = owner.loadCommands(new AbortController().signal);
    const rejected = commands.catch((reason: unknown) => reason);

    owner.failStartup(error);

    await expect(owner.ready).rejects.toBe(error);
    expect(await rejected).toBe(error);
    await expect(owner.initialize()).rejects.toBe(error);
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(runtime.loadCommands).not.toHaveBeenCalled();
    expect(getInteractiveModSession(config)).toBe(owner);
  });

  // 【補足】UI 表示用の状態フラグ starting（起動中）と failed（Mods の読み込み失敗）の遷移を確認する:
  // 1. 正常に読み込めば starting: true → false、failed は false のまま
  // 2. 読み込み失敗なら Promise が確定した時点で starting: false / failed: true、close すると failed は false
  // 3. ホスト側の起動失敗（failStartup）は「Mods の読み込み失敗」ではないので failed は false
  // 4. 起動前に close しても starting は false になる
  it('reports startup until the Mods load, fail or close, and a failed load', async () => {
    const loaded = setup();
    expect(loaded.owner.starting).toBe(true);
    await loaded.owner.initialize();
    expect(loaded.owner.starting).toBe(false);
    expect(loaded.owner.failed).toBe(false);

    const failed = setup();
    failed.runtime.initialize.mockRejectedValue(new Error('Bad Mod'));
    expect(failed.owner.failed).toBe(false);
    const initialization = failed.owner.initialize();
    await expect(initialization).rejects.toThrow('Bad Mod');
    // Set as the load settles, not a tick later.
    // フラグは読み込みが確定した時点で設定される（1 tick 後ではない）。
    // 【補足】tick はイベントループの 1 周。await の直後に同期的に確認しても値が更新済みであることを保証する。
    expect(failed.owner.starting).toBe(false);
    expect(failed.owner.failed).toBe(true);
    void failed.owner.close();
    expect(failed.owner.failed).toBe(false);

    // A session that failed to start before loading the Mods is not a failed
    // Mod load, so its own error is the one reported.
    // Mods を読み込む前に起動に失敗したセッションは「Mod の読み込み失敗」ではないので、
    // そのセッション自身のエラーが報告される。
    const session = setup();
    session.owner.failStartup(new Error('Config failed'));
    expect(session.owner.starting).toBe(false);
    expect(session.owner.failed).toBe(false);
    await expect(session.owner.ready).rejects.toThrow('Config failed');

    const closed = setup();
    void closed.owner.close();
    expect(closed.owner.starting).toBe(false);
  });

  // 【補足】Mods の初期化が進行中・完了後にホスト側の復旧処理が失敗しても（failStartup）、すでに始まった
  // Mods の準備状態（ready）は壊さず、その後のコマンド読み込みも普通に行えること。
  // `let release!: () => void;` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション。
  it('leaves Mod readiness intact when later host recovery fails', async () => {
    const { owner, runtime } = setup();
    let release!: () => void;
    runtime.initialize.mockImplementation(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const initialization = owner.initialize();
    owner.failStartup(new Error('Background recovery failed'));
    release();

    await initialization;
    await expect(owner.ready).resolves.toBeUndefined();
    owner.failStartup(new Error('Later recovery failed'));
    await owner.loadCommands(new AbortController().signal);
    expect(runtime.initialize).toHaveBeenCalledOnce();
    expect(runtime.loadCommands).toHaveBeenCalledOnce();
  });

  // 【補足】Mod が transcript（会話履歴の表示）に出すログの扱い:
  // - 描画側（subscribe）が接続される前のログはバッファに溜め、接続時にまとめて渡す
  // - ログには発行時のセッション ID が付き、現在のセッション ID と違う古いセッションのログは捨てる
  //   （/clear などでセッションが切り替わった後に古い出力が混ざらないように）
  // また setPresentation で設定した表示情報（全画面か・桁数）が host.presentation() で Mod に見えること、
  // 環境変数 NO_COLOR があれば isColorless: true が付くことも確認する。
  it('buffers current transcript logs across renderer attachment and drops old-session output', () => {
    const { owner, host, config } = setup();
    host.log({ to: 'transcript', text: 'stale' }, 'mod', 'old');
    vi.mocked(config.getSessionId).mockReturnValue('new');
    host.log({ to: 'transcript', text: 'current' }, 'mod', 'new');
    const first = vi.fn();
    const detachFirst = owner.subscribe(first);
    expect(first).toHaveBeenCalledExactlyOnceWith('[Mod mod] current');
    const second = vi.fn();
    owner.subscribe(second);
    detachFirst();
    host.log({ to: 'transcript', text: 'late old' }, 'mod', 'old');
    host.log({ to: 'transcript', text: 'next' }, 'mod', 'new');
    expect(second).toHaveBeenCalledExactlyOnceWith('[Mod mod] next');
    owner.setPresentation({ isFullscreen: true, columns: 120 });
    expect(host.presentation()).toEqual({ isFullscreen: true, columns: 120 });
    vi.stubEnv('NO_COLOR', '1');
    try {
      expect(host.presentation()).toEqual({
        isFullscreen: true,
        columns: 120,
        isColorless: true,
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】Mod 名（プラグインラベル）や起動エラー文は 1 行に整え、改行や双方向制御文字（\u202e, \u2066）を
  // 取り除く（表示の偽装を防ぐ）。一方、ログ本文の改行・タブはそのまま残す（複数行の出力を潰さない）。
  it('sanitizes plugin labels and startup errors without flattening transcript logs', async () => {
    const { owner, host, runtime } = setup();
    const logs = vi.fn();
    owner.subscribe(logs);
    host.log(
      { to: 'transcript', text: 'line one\nline two\tvalue' },
      'bad\nname\u202e',
      'old',
    );
    expect(logs).toHaveBeenCalledWith(
      '[Mod bad name] line one\nline two\tvalue',
    );
    runtime.initialize.mockRejectedValue(new Error('bad\nconfig\u2066'));
    await expect(owner.initialize()).rejects.toThrow('bad');
    expect(logs).toHaveBeenLastCalledWith(
      'Mods failed to initialize: Error: bad config',
    );
  });

  // 【補足】描画場所（site。例: 入力欄の上 'AbovePrompt'）は最初の initialize で指定されたものだけが有効で、
  // 2 回目以降の指定は無視される。バンド（Mod が描く UI 領域）については:
  // - host.draw で描かれた最後の描画ツリーと所有 Mod、更新回数（revision）を保持し、購読者に通知する
  // - ENGINE_NODE を描くとバンドを消す（同じ内容の 2 回目は変化が無いので通知しない）
  // - close するとバンドを消して購読者に通知し、以後 setRenderInput は runtime に転送しない
  it('offers the sites its first initialize names and keeps the band’s last tree', async () => {
    const { owner, host, runtime } = setup();
    expect(host.sites!()).toEqual([]);
    await owner.initialize(['AbovePrompt']);
    await owner.initialize([]);
    expect(host.sites!()).toEqual(['AbovePrompt']);
    const input = { component: 'AbovePrompt' } as ModBandInput;
    owner.setRenderInput(input);
    expect(runtime.setRenderInput).toHaveBeenCalledExactlyOnceWith(input);

    const listener = vi.fn();
    const unsubscribe = owner.subscribeBand(listener);
    const tree: ModRenderElement = { type: 'Text', children: ['☀'] };
    host.draw!(tree, 'token-weather');
    host.draw!(tree, 'token-weather');
    expect(owner.getBand()).toEqual({
      tree,
      owner: 'token-weather',
      revision: 2,
    });
    expect(listener).toHaveBeenCalledTimes(2);
    host.draw!(ENGINE_NODE, 'token-weather');
    host.draw!(ENGINE_NODE, 'token-weather');
    expect(owner.getBand()).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(3);

    host.draw!(tree, 'token-weather');
    await owner.close();
    expect(owner.getBand()).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(5);
    owner.setRenderInput(input);
    expect(runtime.setRenderInput).toHaveBeenCalledOnce();
    unsubscribe();
  });

  // 【補足】Mod がユーザーのプロンプト送信をフックする（prompt.submit）機能は、最初の initialize で
  // prompts: true と指定された場合だけ有効。有効な間は submitPrompt が runtime（Mod）に渡して書き換え結果を返す。
  // close 後は Mod を通さず、入力されたままのプロンプトを返す。
  it('raises prompt.submit only when its first initialize says so, until it closes', async () => {
    const { owner, host, runtime } = setup();
    expect(host.prompts!()).toBe(false);
    Object.defineProperty(runtime, 'hearsPrompts', { value: true });
    expect(owner.hearsPrompts).toBe(true);
    await owner.initialize(['AbovePrompt'], { prompts: true });
    await owner.initialize(['AbovePrompt']);
    expect(host.prompts!()).toBe(true);
    const signal = new AbortController().signal;
    expect(await owner.submitPrompt('Fix it', signal)).toEqual({
      text: 'Fix it!',
    });
    expect(runtime.submitPrompt).toHaveBeenCalledExactlyOnceWith(
      'Fix it',
      signal,
    );
    await owner.close();
    expect(owner.hearsPrompts).toBe(false);
    // A closed owner lets the prompt through as typed.
    // close 済みの所有者は、プロンプトを入力されたまま通す。
    expect(await owner.submitPrompt('Fix it', signal)).toEqual({
      text: 'Fix it',
    });
    expect(runtime.submitPrompt).toHaveBeenCalledOnce();
  });

  // 【補足】Mod 自身がプロンプトを送る（`$.prompt.submit`）機能は、最初の initialize で runsPrompts: true の
  // 場合だけ有効。キューへの出し入れ（take/return）、人が入力したことの通知（notePersonPrompt）、
  // 停止（stopSubmittedPrompts）は runtime に委譲され、Mod がキューに積んだら購読者に通知される
  // （UI はアイドル時にそれを取り出して実行する）。close 後は何も実行せず、購読者にも通知しない。
  it('runs the Mods’ prompts only when its first initialize says so, until it closes', async () => {
    const { owner, host, runtime } = setup();
    const queued = { plugin: 'lint', text: 'Fix it' };
    const queue = {
      hasSubmittedPrompts: true,
      takeSubmittedPrompt: vi.fn(() => queued),
      returnSubmittedPrompt: vi.fn(),
      notePersonPrompt: vi.fn(),
      stopSubmittedPrompts: vi.fn(),
    };
    Object.assign(runtime, queue);
    expect(host.runsPrompts!()).toBe(false);
    await owner.initialize(['AbovePrompt'], {
      prompts: true,
      runsPrompts: true,
    });
    await owner.initialize(['AbovePrompt']);
    expect(host.runsPrompts!()).toBe(true);
    const listener = vi.fn();
    const unsubscribe = owner.subscribePrompts(listener);
    host.promptQueued!();
    expect(listener).toHaveBeenCalledOnce();
    unsubscribe();
    host.promptQueued!();
    expect(listener).toHaveBeenCalledOnce();
    expect(owner.hasSubmittedPrompts).toBe(true);
    expect(owner.takeSubmittedPrompt()).toBe(queued);
    owner.returnSubmittedPrompt(queued);
    expect(queue.returnSubmittedPrompt).toHaveBeenCalledWith(queued);
    owner.notePersonPrompt();
    owner.stopSubmittedPrompts();
    expect(queue.notePersonPrompt).toHaveBeenCalledOnce();
    expect(queue.stopSubmittedPrompts).toHaveBeenCalledOnce();
    owner.subscribePrompts(listener);
    await owner.close();
    // A closed owner runs none, and its listeners hear no more.
    // close 済みの所有者はプロンプトを一切実行せず、リスナーにもそれ以上通知しない。
    expect(owner.hasSubmittedPrompts).toBe(false);
    expect(owner.takeSubmittedPrompt()).toBeUndefined();
    host.promptQueued!();
    expect(listener).toHaveBeenCalledOnce();
  });

  // 【補足】起動前に close した場合: 待機中のコマンド読み込みをエラーで解放し（UI が永遠に待たないように）、
  // runtime の close は 2 回呼んでも 1 回だけ、Mods の初期化は行わず、所有者の登録も外す。
  it('closing before startup releases pending command loaders and removes the owner', async () => {
    const { config, owner, runtime } = setup();
    const commands = owner.loadCommands(new AbortController().signal);
    const rejected = commands.catch((error: unknown) => error);
    await Promise.all([owner.close(), owner.close()]);
    expect(await rejected).toBeInstanceOf(Error);
    expect(runtime.close).toHaveBeenCalledOnce();
    expect(runtime.initialize).not.toHaveBeenCalled();
    expect(getInteractiveModSession(config)).toBeUndefined();
  });
});
