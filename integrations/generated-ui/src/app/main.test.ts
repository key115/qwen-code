/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createShowResult, parseToolResult } from '../contracts.js';
import type { GeneratedDocument } from '../contracts.js';
import type { CaptureResult, ViewState, ViewStateHost } from './controller.js';
import type { UiEffect } from './runtime-contract.js';

// 【補足】このファイルの役割: main.ts（MCP App のエントリポイント。カードの外枠 UI・ホストとの通信・
// 「分析を続ける」送信・状態保存・コピー/ダウンロードを担当）の結合テスト。DOM は jsdom で、
// 実際の src/app/index.html を読み込んでから main.ts を import して起動する。
// モックの方針:
//   - @modelcontextprotocol/ext-apps の App（ホストとの通信クライアント）は偽物 bridge に置き換え、
//     sendMessage / updateModelContext / request / downloadFile の呼ばれ方を検証する
//   - ViewSurface / ViewController は本物を継承したサブクラスに差し替え、main.ts が渡したコールバック
//     （onStatus・onDocument・onEvent・stateHost・onEffect）を presentation に横取りして、テストから直接呼べるようにする
//   - captureSnapshot() だけはテストが返り値を決められるようにする
//   - Worker は undefined にして、生成 JS は実行しない（外枠の振る舞いだけを検証する）

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価されるので、ファクトリ内から参照する共有オブジェクトを
// ここで作る（vi.mock は import より前に巻き上げられるため、通常の const は未初期化で参照できない）。
const presentation = vi.hoisted(() => ({
  onStatus: undefined as ((state: ViewState) => void) | undefined,
  onDocument: undefined as ((document: GeneratedDocument) => void) | undefined,
  capture: vi.fn<() => CaptureResult>(),
  stateHost: undefined as ViewStateHost | undefined,
  onEffect: undefined as ((effect: UiEffect) => void) | undefined,
  onEvent: undefined as
    | ((event: {
        id: string;
        type: 'input' | 'change' | 'click';
        value: string;
        checked: boolean;
      }) => void)
    | undefined,
}));
// 【補足】ViewSurface の第 2 引数（ユーザー操作の通知コールバック）を横取りし、テストから「ユーザーが操作した」ことを再現できるようにする。
vi.mock('./surface.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./surface.js')>();
  return {
    ...actual,
    ViewSurface: class extends actual.ViewSurface {
      constructor(...args: ConstructorParameters<typeof actual.ViewSurface>) {
        super(...args);
        presentation.onEvent = args[1];
      }
    },
  };
});
// 【補足】ViewController のコンストラクター引数（main.ts が渡すコールバック群）を横取りし、
// captureSnapshot() の結果をテスト側で自由に決められるようにする。
vi.mock('./controller.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./controller.js')>();
  return {
    ...actual,
    ViewController: class extends actual.ViewController {
      constructor(
        ...args: ConstructorParameters<typeof actual.ViewController>
      ) {
        super(...args);
        presentation.onStatus = args[3];
        presentation.onDocument = args[2];
        presentation.stateHost = args[4];
        presentation.onEffect = args[5];
      }
      override captureSnapshot() {
        return presentation.capture();
      }
    },
  };
});

// 【補足】ホスト通信クライアント（App）の偽物。addEventListener で登録されたハンドラーは events に保存し、
// テストから bridge.events.get('toolresult')!(...) のように呼んでホストからのイベントを再現する。
// onteardown（ホストによる App 破棄）のハンドラーも保存する。
const bridge = vi.hoisted(() => ({
  events: new Map<string, (value?: unknown) => void>(),
  connect: vi.fn(),
  getHostContext: vi.fn(),
  getHostVersion: vi.fn(),
  getHostCapabilities: vi.fn(),
  sendMessage: vi.fn(),
  updateModelContext: vi.fn(),
  request: vi.fn(),
  downloadFile: vi.fn(),
  onteardown: undefined as (() => Promise<object>) | undefined,
}));
vi.mock('@modelcontextprotocol/ext-apps', () => ({
  App: class {
    constructor() {
      return {
        ...bridge,
        addEventListener: (name: string, callback: (value?: unknown) => void) =>
          bridge.events.set(name, callback),
        set onteardown(callback: () => Promise<object>) {
          bridge.onteardown = callback;
        },
      };
    }
  },
  applyDocumentTheme: vi.fn(),
  applyHostStyleVariables: vi.fn(),
}));

const input = {
  title: 'Verified capacity',
  summary: 'Four workers provide 100 requests/s.',
  html: '<output id="answer">100</output>',
  css: '',
  javascript: '',
};
// 【補足】DOM 参照のヘルパーと、ViewController からの状態通知を模す present()（既定は ready・表示可能）。
const text = (id: string) => document.getElementById(id)!.textContent;
const frame = () => document.getElementById('view') as HTMLIFrameElement;
const stop = () => document.getElementById('stop') as HTMLButtonElement;
function present(state: Partial<ViewState>) {
  presentation.onStatus!({
    phase: 'ready',
    viewAvailable: true,
    rejectedEvents: 0,
    ...state,
  });
}

// 【補足】毎回 main.ts を新しく import し直す（モジュールレベルの状態をリセットするため vi.resetModules()）。
// 既定のホストは Web Shell（qwen-code-web-shell）でメッセージ送信に対応、モデルコンテキスト更新は非対応、
// captureSnapshot は 'not-ready'。Worker を undefined にして生成 JS の実行を止める。
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  presentation.onStatus = undefined;
  bridge.events.clear();
  bridge.connect.mockResolvedValue(undefined);
  bridge.getHostContext.mockReturnValue({});
  bridge.getHostVersion.mockReturnValue({ name: 'qwen-code-web-shell' });
  bridge.getHostCapabilities.mockReturnValue({ message: { text: {} } });
  bridge.sendMessage.mockResolvedValue({});
  bridge.updateModelContext.mockResolvedValue({});
  bridge.request.mockResolvedValue({});
  bridge.downloadFile.mockResolvedValue({});
  presentation.capture.mockReturnValue({ ok: false, reason: 'not-ready' });
  vi.stubGlobal('Worker', undefined);
  document.body.innerHTML = readFileSync('src/app/index.html', 'utf8');
  await import('./main.js');
});

const continuation = () =>
  document.getElementById('continue-analysis') as HTMLButtonElement;
const capture = (value = '8'): Extract<CaptureResult, { ok: true }> => ({
  ok: true,
  snapshot: {
    schemaVersion: 1,
    documentId: 'g1-example',
    activationId: 'one',
    appliedSequence: 2,
    baseInputRevision: 1,
    inputRevision: 1,
    inputs: { workers: { value, checked: false } },
  },
  rejectedEvents: 0,
});
// 【補足】ready(): ドキュメント受信を通知し、captureSnapshot が「状態通知 → value '8' のスナップショット」を返すようにして ready 状態にする。
// deferred(): テストから解決/拒否のタイミングを制御できる Promise（sendMessage の応答待ちを再現する）。
function ready() {
  presentation.onDocument!(parseToolResult(createShowResult(input)));
  presentation.capture.mockImplementation(() => {
    present({});
    return capture();
  });
  present({});
}
function deferred() {
  let resolve!: (result: { isError?: boolean }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ isError?: boolean }>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// 【補足】ホストのコンテキスト（ロケールなど）を変えて App を起動し直す。teardown → モジュール再読み込み → 接続完了待ち。
async function reconnect(context: Record<string, unknown>) {
  await bridge.onteardown!();
  vi.resetModules();
  bridge.getHostContext.mockReturnValue(context);
  await import('./main.js');
  await vi.waitFor(() => expect(bridge.connect).toHaveBeenCalled());
  await Promise.resolve();
}

const interact = () =>
  presentation.onEvent!({
    id: 'workers',
    type: 'input',
    value: '8',
    checked: false,
  });

// 【補足】「チャットを続けるだけで、変更した値が次のメッセージに添付される」機能（updateModelContext）の検証。
describe('keep chatting with the applied values', () => {
  // 【補足】モデルコンテキスト更新（updateModelContext）に対応したホストとして App を起動し直す。
  async function withContextHost() {
    await bridge.onteardown!();
    vi.resetModules();
    bridge.getHostCapabilities.mockReturnValue({
      message: { text: {} },
      updateModelContext: { text: {} },
    });
    await import('./main.js');
    await vi.waitFor(() => expect(bridge.connect).toHaveBeenCalled());
    await Promise.resolve();
  }

  // 【補足】ユーザーが操作した後の状態通知で、デバウンス（800 ms）後に 'context' モードの本文が送られること。
  // 同じ値のままなら再送しないことも確認する（実時間で 1.2 秒待つ）。
  it('offers the applied values as model context after the user changes them', async () => {
    await withContextHost();
    ready();
    expect(text('continuation-help')).toContain('keep chatting');
    interact();
    present({});
    await vi.waitFor(
      () => expect(bridge.updateModelContext).toHaveBeenCalledTimes(1),
      { timeout: 3000 },
    );
    const [request] = bridge.updateModelContext.mock.calls[0];
    expect(request.content[0].type).toBe('text');
    expect(request.content[0].text).toContain('attached to their message');
    expect(request.content[0].text).toContain('"value": "8"');
    // The capture it made publishes again; unchanged values are not resent.
    // （取得処理自体が状態通知を再度発行するが、値が変わっていないので再送されない）
    present({});
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(bridge.updateModelContext).toHaveBeenCalledTimes(1);
  });

  // 【補足】ユーザーが一度も操作していなければ、初期値をコンテキストとして送らない（会話に不要な情報を足さない）。
  it('does not offer context before the user interacts', async () => {
    await withContextHost();
    ready();
    present({});
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(bridge.updateModelContext).not.toHaveBeenCalled();
  });

  // 【補足】非対応ホストでは送らず、説明文にも「チャットを続けて」の案内を出さない。
  it('does not offer context to hosts without model context support', async () => {
    ready();
    interact();
    present({});
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(bridge.updateModelContext).not.toHaveBeenCalled();
    expect(text('continuation-help')).not.toContain('keep chatting');
  });
});

// 【補足】カードの外枠（タイトル・状態表示・ボタン等）の表示と多言語化の検証。
describe('card frame', () => {
  // 【補足】ホストのロケールが zh-CN なら外枠の文言を簡体字中国語にし、html 要素の lang も設定する。
  it('uses the host locale for its own text', async () => {
    await reconnect({ locale: 'zh-CN' });
    expect(text('title')).toBe('交互视图');
    expect(frame().title).toBe('生成的交互内容');
    ready();
    expect(text('stop')).toBe('停止');
    expect(text('continue-analysis')).toBe('用当前参数继续分析');
    expect(text('status')).toBe('已应用最新更新');
    expect(document.documentElement.lang).toBe('zh-CN');
  });

  // 【補足】hostcontextchanged イベントで、起動後でも言語を切り替える。
  it('switches language when the host context changes', async () => {
    ready();
    expect(text('stop')).toBe('Stop');
    bridge.getHostContext.mockReturnValue({ locale: 'zh-CN' });
    bridge.events.get('hostcontextchanged')!();
    expect(text('stop')).toBe('停止');
    expect(text('status')).toBe('已应用最新更新');
  });

  // 【補足】App 自身のエラー文（時間制限超過など）は翻訳するが、生成コード由来のスクリプトエラーはそのまま表示する
  // （モデルに修正を依頼するとき原文が必要なため）。
  it('localizes the frame’s own failures but not the document’s', async () => {
    await reconnect({ locale: 'zh-CN' });
    ready();
    present({
      phase: 'error',
      viewAvailable: false,
      error: 'The view exceeded its execution time limit.',
    });
    expect(text('status')).toBe('视图超出了执行时间限制。');
    await reconnect({ locale: 'zh-CN' });
    ready();
    present({
      phase: 'error',
      viewAvailable: false,
      error: "Script error: ReferenceError: 'total' is not defined",
    });
    expect(text('status')).toBe(
      "Script error: ReferenceError: 'total' is not defined",
    );
  });

  // 【補足】ビュー表示前に停止した場合はオーバーレイではなく注意文で「開き直せば再開できる」と案内する。
  it('says how to start again when stopped before the view appeared', () => {
    present({ phase: 'stopped', viewAvailable: false });
    expect(document.getElementById('stopped')!.hidden).toBe(true);
    expect(document.getElementById('notice')!.hidden).toBe(false);
    expect(text('notice')).toBe('Reopen the view to start it again.');
  });

  // 【補足】表示済みのビューを停止したら、入力がまだ動くように見えないよう停止オーバーレイを重ねる。
  it('overlays a stopped view instead of leaving its controls looking live', () => {
    ready();
    present({ phase: 'stopped', viewAvailable: true });
    expect(document.getElementById('stopped')!.hidden).toBe(false);
    expect(text('stopped-title')).toBe('This view is stopped.');
  });

  // 【補足】要約の折りたたみ/展開ボタン。展開中に幅が広がって折りたたんでも収まるようになったら、ボタン自体を隠す。
  it('toggles the collapsed summary', () => {
    ready();
    const toggle = document.getElementById(
      'summary-toggle',
    ) as HTMLButtonElement;
    const summary = document.getElementById('summary')!;
    expect(summary.dataset['collapsed']).toBe('true');
    toggle.click();
    expect(summary.dataset['collapsed']).toBe('false');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent).toBe('Show less');
    // Widened while expanded: the collapsed summary now fits.
    // （展開中に幅が広がり、折りたたんだ状態でも要約が収まるようになった状況を模す）
    Object.defineProperty(summary, 'scrollHeight', { value: 39 });
    Object.defineProperty(summary, 'clientHeight', { value: 39 });
    toggle.click();
    expect(summary.dataset['collapsed']).toBe('true');
    expect(toggle.hidden).toBe(true);
  });
});

// 【補足】ホスト（Web Shell）ではユーザーが送信前にメッセージをレビューする。そのレビュー結果
// （_meta の 'qwen-code/message-review'）に応じた表示の検証。
describe('review outcomes reported by the host', () => {
  // 【補足】キャンセル・期限切れ・失敗は「送られていない」ことが確定しているので、元のボタンに戻して再試行可能にする。
  it.each([
    ['cancelled', 'Not sent.'],
    ['expired', 'The review timed out. Nothing was sent.'],
    ['failed', 'Not sent.'],
  ])(
    'returns to the original action after a %s review',
    async (outcome, message) => {
      bridge.sendMessage.mockResolvedValue({
        isError: true,
        _meta: { 'qwen-code/message-review': outcome },
      });
      ready();
      continuation().click();
      await vi.waitFor(() => expect(text('continuation-status')).toBe(message));
      expect(text('continue-analysis')).toBe(
        'Continue analysis with current parameters',
      );
      expect(continuation().disabled).toBe(false);
    },
  );

  // 【補足】1 回目が「受理されたか確認できない」結果だった後、2 回目がキャンセルされても、
  // 「前の要求がまだ処理中かもしれない」警告と「セッションを確認してから再レビュー」ボタンは残す（二重送信の注意を消さない）。
  it('keeps an earlier attempt’s warning when a retry is not sent', async () => {
    bridge.sendMessage.mockResolvedValueOnce({ isError: true });
    ready();
    continuation().click();
    await vi.waitFor(() =>
      expect(text('continue-analysis')).toBe(
        'Review again after checking the session',
      ),
    );
    bridge.sendMessage.mockResolvedValueOnce({
      isError: true,
      _meta: { 'qwen-code/message-review': 'cancelled' },
    });
    continuation().click();
    await vi.waitFor(() =>
      expect(text('continuation-status')).toContain(
        'An earlier request may still be in flight',
      ),
    );
    expect(text('continue-analysis')).toBe(
      'Review again after checking the session',
    );
  });

  // 【補足】ホストが理由（'qwen-code/message-error'）を返した場合は「送られていません。」に続けて表示する。
  it('shows why the host did not send the values', async () => {
    bridge.sendMessage.mockResolvedValue({
      isError: true,
      _meta: {
        'qwen-code/message-review': 'failed',
        'qwen-code/message-error':
          'The session is busy. Wait for it to finish, then send the message again.',
      },
    });
    ready();
    continuation().click();
    await vi.waitFor(() =>
      expect(text('continuation-status')).toBe(
        'Not sent. The session is busy. Wait for it to finish, then send the message again.',
      ),
    );
    expect(continuation().disabled).toBe(false);
  });

  // 【補足】未知の結果（送信後の不明な状態）は、送られた可能性があるので「確認できない」警告として扱う。
  it('keeps the unconfirmed warning for outcomes after dispatch', async () => {
    bridge.sendMessage.mockResolvedValue({
      isError: true,
      _meta: { 'qwen-code/message-review': 'unknown' },
    });
    ready();
    continuation().click();
    await vi.waitFor(() =>
      expect(text('continuation-status')).toContain('could not be confirmed'),
    );
    expect(text('continue-analysis')).toBe(
      'Review again after checking the session',
    );
  });
});

// 【補足】ビューがエラーになったとき「アシスタントにこのビューの修正を依頼」ボタンでセッションへエラーを送る機能の検証。
describe('ask the session to fix a failed view', () => {
  const error =
    "Script error: ReferenceError: 'total' is not defined (line 3, column 7).";

  // 【補足】エラー時はボタンが「修正を依頼」に変わるが、クリックされるまで送らない。連打しても送信は 1 回だけ、
  // パラメーターの取得（capture）も行わない。本文にはタイトル・エラー文・再表示に使うツール名 generated_ui_show が入る。
  // 受理後もボタンは無効のまま（同じエラーで重複依頼しない）。
  it('offers the error for review and sends it only on explicit activation', async () => {
    const pending = deferred();
    bridge.sendMessage.mockReturnValue(pending.promise);
    ready();
    present({ phase: 'error', viewAvailable: false, error });
    expect(continuation().disabled).toBe(false);
    expect(continuation().textContent).toBe(
      'Ask the assistant to fix this view',
    );
    expect(bridge.sendMessage).not.toHaveBeenCalled();
    continuation().click();
    continuation().click();
    expect(presentation.capture).not.toHaveBeenCalled();
    expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
    const [message] = bridge.sendMessage.mock.calls[0];
    expect(message.content[0].text).toContain('"Verified capacity"');
    expect(message.content[0].text).toContain(error);
    expect(message.content[0].text).toContain('generated_ui_show');
    expect(continuation().disabled).toBe(true);
    pending.resolve({});
    await vi.waitFor(() =>
      expect(text('continuation-status')).toContain('session accepted'),
    );
    expect(continuation().disabled).toBe(true);
  });

  // 【補足】受理を確認できなかった場合は、セッションを確認したうえで再レビューできるようボタンを有効に戻す。
  it('lets the user review again after an unconfirmed request', async () => {
    bridge.sendMessage.mockResolvedValue({ isError: true });
    ready();
    present({ phase: 'error', viewAvailable: false, error });
    continuation().click();
    await vi.waitFor(() =>
      expect(continuation().textContent).toBe(
        'Review again after checking the session',
      ),
    );
    expect(continuation().disabled).toBe(false);
  });

  // 【補足】ホストやブラウザ側の問題（生成コードのせいではない）は、モデルに直させても意味がないので修正依頼を出さない。
  it.each([
    'The interactive host is unavailable. Use the summary.',
    'This browser cannot run the view. Use the summary.',
  ])('does not offer host failures: %s', (hostError) => {
    ready();
    present({ phase: 'error', viewAvailable: false, error: hostError });
    expect(continuation().disabled).toBe(true);
    continuation().click();
    expect(bridge.sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】Web Shell 以外のホスト（送信前レビューが無い）では修正依頼を出さない。ユーザーの確認なしにメッセージを送らないため。
  it('does not offer a fix without message review', async () => {
    await bridge.onteardown!();
    vi.resetModules();
    bridge.getHostVersion.mockReturnValue({ name: 'other' });
    await import('./main.js');
    ready();
    present({ phase: 'error', viewAvailable: false, error });
    expect(continuation().disabled).toBe(true);
  });
});

// 【補足】「現在のパラメーターで分析を続ける」ボタン（continueWithParameters）の検証。
describe('continue analysis from the trusted App', () => {
  // 【補足】主な確認点:
  //   1. クリックされるまで capture しない。連打（click() と合成 MouseEvent）しても capture・送信は 1 回だけ
  //   2. 送信本文はユーザーロールのテキスト 1 件で、値とタイトルを含むが要約（モデル自身が書いた文）は含まない
  //   3. タイムアウト 210 秒、中断シグナル付き
  //   4. 送信後に値が変わっても、送ったメッセージ本文は変わらない（凍結）。応答待ちの間ボタンは無効
  //   5. 受理されたら「受理済み、まだ実行中かもしれない」と表示し、再びクリックすると新しい値（12）で送れる
  it('captures only on explicit activation, freezes text and locks repeated activation', async () => {
    const pending = deferred();
    bridge.sendMessage.mockReturnValue(pending.promise);
    ready();
    present({});
    expect(presentation.capture).not.toHaveBeenCalled();
    continuation().click();
    continuation().click();
    continuation().dispatchEvent(new MouseEvent('click'));
    expect(presentation.capture).toHaveBeenCalledTimes(1);
    expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = bridge.sendMessage.mock.calls[0];
    expect(message.role).toBe('user');
    expect(message.content).toHaveLength(1);
    expect(message.content[0].type).toBe('text');
    expect(message.content[0].text).toContain('"value": "8"');
    expect(message.content[0].text).toContain('"title": "Verified capacity"');
    expect(message.content[0].text).not.toContain(input.summary);
    expect(options.timeout).toBe(210_000);
    expect(options.signal.aborted).toBe(false);
    const frozen = message.content[0].text;
    presentation.capture.mockReturnValue(capture('12'));
    present({ phase: 'dirty', rejectedEvents: 3 });
    present({});
    expect(continuation().disabled).toBe(true);
    expect(message.content[0].text).toBe(frozen);
    pending.resolve({});
    await vi.waitFor(() =>
      expect(text('continuation-status')).toContain('session accepted'),
    );
    expect(text('continuation-status')).toContain('may still be running');
    expect(continuation().disabled).toBe(false);
    continuation().click();
    expect(bridge.sendMessage).toHaveBeenCalledTimes(2);
    expect(bridge.sendMessage.mock.calls[1][0].content[0].text).toContain(
      '"value": "12"',
    );
  });

  // 【補足】ready 以外の状態ではボタンが無効で、クリックしても capture も送信もしない。
  it.each([
    'waiting',
    'starting',
    'running',
    'dirty',
    'stopped',
    'error',
  ] as const)('does not capture or send in %s', (phase) => {
    present({ phase });
    continuation().click();
    expect(continuation().disabled).toBe(true);
    expect(presentation.capture).not.toHaveBeenCalled();
    expect(bridge.sendMessage).not.toHaveBeenCalled();
  });

  // 【補足】ボタン表示は ready でも、クリック時の capture で実はまだ送れない（dirty / busy / not-ready）と分かった場合は、
  // 送らずに「パラメーターの準備ができていない」と表示する（表示の状態を信用せずクリック時に再確認する）。
  it.each(['dirty', 'busy', 'not-ready'] as const)(
    'rechecks %s when a ready button is stale',
    (reason) => {
      ready();
      presentation.capture.mockReturnValue({ ok: false, reason });
      continuation().click();
      expect(bridge.sendMessage).not.toHaveBeenCalled();
      expect(text('continuation-status')).toContain('Parameters are not ready');
    },
  );

  // 【補足】本文が 16 KiB を超える場合は、ホストへ送る前（RPC 前）に拒否して理由を表示し、ボタンは有効のまま。
  it('rejects an oversized complete message before RPC', () => {
    ready();
    const large = {
      ...capture(),
      snapshot: {
        ...capture().snapshot,
        inputs: Object.fromEntries(
          Array.from({ length: 8 }, (_, i) => [
            `value${i}`,
            { value: 'a'.repeat(1950), checked: false },
          ]),
        ),
      },
    };
    presentation.capture.mockReturnValue(large);
    continuation().click();
    expect(bridge.sendMessage).not.toHaveBeenCalled();
    expect(text('continuation-status')).toContain('exceeds 16 KiB');
    expect(continuation().disabled).toBe(false);
  });

  // 【補足】isError の結果や通信エラー（reject）で受理を確認できなかった場合は、二重送信の可能性を警告し、
  // 状態通知だけでは自動再送しない。ユーザーが明示的にもう一度クリックしたときに新しい値で再送する。
  it.each(['result', 'rejection'] as const)(
    'requires an explicit fresh review after an unconfirmed %s',
    async (kind) => {
      ready();
      if (kind === 'result')
        bridge.sendMessage.mockResolvedValue({ isError: true });
      else bridge.sendMessage.mockRejectedValue(new Error('connection lost'));
      continuation().click();
      await vi.waitFor(() =>
        expect(text('continuation-status')).toContain(
          'Acceptance could not be confirmed',
        ),
      );
      expect(text('continuation-status')).toContain('could duplicate');
      expect(text('continuation-status')).toContain('may still be in flight');
      expect(text('continue-analysis')).toContain('checking the session');
      present({});
      expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
      presentation.capture.mockReturnValue(capture('new'));
      continuation().click();
      expect(bridge.sendMessage).toHaveBeenCalledTimes(2);
      expect(bridge.sendMessage.mock.calls[1][0].content[0].text).toContain(
        '"value": "new"',
      );
    },
  );

  // 【補足】送信の応答待ち中にカードが終端（停止ボタン・エラー・ツール取り消し・ページ離脱・ホストによる破棄）したら、
  // AbortSignal で待ちを打ち切り、「（中断しても）送信済みの要求は取り消されない」と表示する。
  // その後に遅れて成功応答が来ても表示を変えず、ボタンは無効のまま。
  it.each(['stop', 'error', 'toolcancelled', 'pagehide', 'teardown'])(
    'aborts waiting and ignores late success after %s',
    async (reason) => {
      const pending = deferred();
      bridge.sendMessage.mockReturnValue(pending.promise);
      ready();
      continuation().click();
      const signal = bridge.sendMessage.mock.calls[0][1].signal;
      if (reason === 'stop') stop().click();
      else if (reason === 'error') present({ phase: 'error' });
      else if (reason === 'toolcancelled')
        bridge.events.get('toolcancelled')!();
      else if (reason === 'pagehide')
        globalThis.dispatchEvent(new Event('pagehide'));
      else await bridge.onteardown!();
      expect(signal.aborted).toBe(true);
      expect(text('continuation-status')).toContain('does not withdraw');
      const terminalText = text('continuation-status');
      pending.resolve({});
      await pending.promise;
      expect(text('continuation-status')).toBe(terminalText);
      expect(continuation().disabled).toBe(true);
      expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】capture の最中に同期的にエラー状態が通知された場合でも送信せず、「送信済み」と誤表示しないこと（再入の考慮）。
  it('handles a terminal status published synchronously during capture', () => {
    ready();
    presentation.capture.mockImplementation(() => {
      present({ phase: 'error' });
      return { ok: false, reason: 'error' };
    });
    continuation().click();
    expect(bridge.sendMessage).not.toHaveBeenCalled();
    expect(continuation().disabled).toBe(true);
    expect(
      document.getElementById('continuation-status')!.dataset['state'],
    ).toBe('terminal');
    expect(text('continuation-status')).not.toContain('already sent');
  });

  // 【補足】受理された後にカードを停止しても「受理済み」の表示は残す（停止で送信が取り消されたように見せない）。
  it('preserves accepted semantics when the card subsequently stops', async () => {
    ready();
    continuation().click();
    await vi.waitFor(() =>
      expect(text('continuation-status')).toContain('session accepted'),
    );
    stop().click();
    expect(text('continuation-status')).toContain('session accepted');
    expect(continuation().disabled).toBe(true);
  });

  // 【補足】ホスト接続中・Web Shell 以外のホスト・テキスト送信非対応のホストでは、ビューの操作や停止はできるが、
  // 「分析を続ける」は無効で送信しない。
  it.each(['connecting', 'other-host', 'no-text'])(
    'keeps local interaction available but does not send with %s',
    async (mode) => {
      await bridge.onteardown!();
      vi.resetModules();
      if (mode === 'connecting')
        bridge.connect.mockReturnValue(new Promise(() => {}));
      if (mode === 'other-host')
        bridge.getHostVersion.mockReturnValue({ name: 'other' });
      if (mode === 'no-text')
        bridge.getHostCapabilities.mockReturnValue({ message: {} });
      await import('./main.js');
      ready();
      expect(frame().hidden).toBe(false);
      expect(stop().disabled).toBe(false);
      continuation().click();
      expect(bridge.sendMessage).not.toHaveBeenCalled();
      expect(continuation().disabled).toBe(true);
    },
  );

  // 【補足】状態通知のたびに同じ送信状態のテキストを書き直さない（MutationObserver で DOM 変更が 0 件であることを確認）。
  // aria-live 領域が書き換わるとスクリーンリーダーが毎回読み上げてしまうため。
  it('does not announce unchanged continuation status on every view update', () => {
    bridge.sendMessage.mockReturnValue(deferred().promise);
    ready();
    continuation().click();
    const observer = new MutationObserver(() => {});
    observer.observe(document.getElementById('continuation-status')!, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    present({});
    present({ phase: 'dirty' });
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
  });
});
// 【補足】各テスト後に App を破棄し、pagehide を発火して進行中の処理を止め、グローバルのスタブと DOM を元に戻す。
afterEach(async () => {
  await bridge.onteardown?.();
  globalThis.dispatchEvent(new Event('pagehide'));
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

// 【補足】ホストから届いたツール結果（toolresult）の表示に関する検証。
describe('generated view result presentation', () => {
  // 【補足】structuredContent のタイトル・要約が、検証済みドキュメントの識別情報と一致しない（中継で改ざんされた可能性）場合は
  // 表示せず、プレースホルダーのままエラーを表示する。検証されていない文言をカードに出さないため。
  it('does not present an identity-mismatched relay title or summary', () => {
    const result = createShowResult(input);
    result.structuredContent = {
      ...result.structuredContent,
      title: 'Unverified',
      summary: 'Unverified summary',
    };
    bridge.events.get('toolresult')!(result);
    expect(text('title')).toBe('Interactive view');
    expect(text('summary')).toBe('Waiting for the completed view…');
    expect(text('status')).toContain('does not match its identity');
  });

  // 【補足】_meta（検証用のドキュメント本体）が無い結果は不正として扱い、生の要約も表示しない。
  it('does not present a raw summary when the snapshot is missing', () => {
    const result = createShowResult(input);
    delete result._meta;
    bridge.events.get('toolresult')!(result);
    expect(text('title')).toBe('Interactive view');
    expect(text('summary')).toBe('Waiting for the completed view…');
    expect(text('status')).toContain('Invalid or unsupported');
  });

  // 【補足】停止・取り消し・ページ離脱・破棄の後に遅れてツール結果が届いても、表示を始めない。
  it.each(['stop', 'toolcancelled', 'pagehide', 'teardown'])(
    'ignores late presentation after %s',
    async (reason) => {
      if (reason === 'stop') document.getElementById('stop')!.click();
      else if (reason === 'toolcancelled')
        bridge.events.get('toolcancelled')!();
      else if (reason === 'teardown') await bridge.onteardown!();
      else globalThis.dispatchEvent(new Event('pagehide'));
      bridge.events.get('toolresult')!(createShowResult(input));
      expect(text('title')).toBe('Interactive view');
      expect(text('summary')).toBe('Waiting for the completed view…');
      expect(document.getElementById('status')!.dataset['state']).toBe(
        'stopped',
      );
    },
  );

  // 【補足】Worker が使えない（このテストでは undefined）ブラウザでも、検証済みのタイトルと要約は表示し、
  // 状態表示で「このブラウザではビューを実行できない」と伝える（要約だけでも情報は得られる）。
  it('retains verified text when the browser cannot start the runtime', async () => {
    bridge.events.get('toolresult')!(createShowResult(input));
    expect(text('title')).toBe(input.title);
    expect(text('summary')).toBe(input.summary);
    await vi.waitFor(() =>
      expect(text('status')).toContain('cannot run the view'),
    );
  });
});

// 【補足】ViewState（phase / lastUpdate / rejectedEvents）に応じた状態表示・注意文・iframe 表示の検証。
describe('generated view interaction feedback', () => {
  // 【補足】starting では iframe を隠して aria-busy、running では表示したまま aria-busy、ready で aria-busy を解除する。
  it('shows an available view while its queued work is still running', () => {
    present({ phase: 'starting', viewAvailable: false });
    expect(frame().hidden).toBe(true);
    expect(frame().getAttribute('aria-busy')).toBe('true');
    expect(text('status')).toContain('Starting');
    expect(stop().disabled).toBe(false);

    present({ phase: 'running' });
    expect(frame().hidden).toBe(false);
    expect(frame().getAttribute('aria-busy')).toBe('true');
    expect(text('status')).toBe('Updating the view…');

    present({ phase: 'ready', lastUpdate: 'applied' });
    expect(frame().getAttribute('aria-busy')).toBe('false');
    expect(text('status')).toBe('Latest update applied');
  });

  // 【補足】dirty は「パラメーターが変わったのでビュー内で適用して」と表示し、「適用済み」とは言わない。
  it('explains unapplied parameters without presenting dirty as applied', () => {
    present({ phase: 'dirty' });
    expect(document.getElementById('status')!.dataset['state']).toBe('dirty');
    expect(text('status')).toContain('Parameters changed');
    expect(text('status')).not.toContain('applied');
    // The one-line status keeps its full text available as the title.
    // （1 行に収まらない状態表示でも、title 属性で全文を確認できるようにしている）
    expect(document.getElementById('status')!.title).toBe(text('status'));
    expect(frame().hidden).toBe(false);
    expect(frame().getAttribute('aria-busy')).toBe('false');
  });

  it.each([
    ['superseded', 'An older update was skipped. Your newer inputs were kept.'],
    ['outdated', 'The displayed update may still use earlier parameters.'],
    // 【補足】lastUpdate が superseded（古い更新を破棄した）/ outdated（古い値で更新した）なら対応する注意文を出す。
  ] as const)('shows the %s update notice', (lastUpdate, message) => {
    present({ phase: 'dirty', lastUpdate });
    expect(text('notice')).toBe(message);
    expect(document.getElementById('notice')!.hidden).toBe(false);
    expect(text('status')).toContain('Parameters changed');
  });

  // 【補足】キュー満杯で拒否された操作がある（rejectedEvents > 0）なら、ready になっても「もう一度操作して」の注意文を残す。
  // superseded の注意文は最新の更新が適用されたら消える。
  it('keeps rejected-interaction feedback when subsequent work becomes ready', () => {
    present({
      phase: 'running',
      lastUpdate: 'superseded',
      rejectedEvents: 3,
    });
    expect(text('notice')).toContain('An older update was skipped');
    expect(text('notice')).toContain('queue was full');

    present({ phase: 'ready', lastUpdate: 'applied', rejectedEvents: 3 });
    expect(text('status')).toBe('Latest update applied');
    expect(text('notice')).toContain('queue was full');
    expect(text('notice')).toContain('repeat the intended action');
    expect(text('notice')).not.toContain('An older update was skipped');
    expect(document.getElementById('notice')!.hidden).toBe(false);
  });

  // 【補足】停止・エラーでは停止ボタンを無効化し、操作に関する古い注意文を消して、状態表示に停止/エラー文を出す。
  it.each(['stopped', 'error'] as const)(
    'disables Stop and clears old interaction notices on %s',
    (phase) => {
      present({
        phase: 'running',
        lastUpdate: 'outdated',
        rejectedEvents: 2,
      });
      expect(text('notice')).not.toBe('');
      present({
        phase,
        lastUpdate: 'outdated',
        rejectedEvents: 2,
        error: 'The event timed out. Use the summary.',
      });
      expect(stop().disabled).toBe(true);
      expect(text('notice')).toBe('');
      expect(document.getElementById('notice')!.hidden).toBe(true);
      expect(frame().getAttribute('aria-busy')).toBe('false');
      expect(text('status')).toBe(
        phase === 'stopped'
          ? 'Stopped'
          : 'The event timed out. Use the summary.',
      );
    },
  );

  // 【補足】status / notice は aria-live="polite"（変化をスクリーンリーダーが読み上げる領域）なので、
  // 表示文言が同じなら（rejectedEvents が 1→2 でも文言は同じ）DOM を書き換えないこと。
  it('does not rewrite live-region text when the rendered messages are unchanged', () => {
    const state = {
      phase: 'running',
      lastUpdate: 'superseded',
      rejectedEvents: 1,
    } as const;
    present(state);
    const observer = new MutationObserver(() => {});
    for (const id of ['status', 'notice']) {
      const region = document.getElementById(id)!;
      expect(region.getAttribute('aria-live')).toBe('polite');
      observer.observe(region, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    }
    present(state);
    present({ ...state, rejectedEvents: 2 });
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();
  });
});

// 【補足】ビュー状態の保存/読み込み（main.ts の stateHost。ホストへの独自リクエスト
// qwen-code/generated-ui-state/load・save で実装）の検証。STATE はホストがこの拡張に対応していることを示す capability。
describe('saved view state', () => {
  const STATE = { experimental: { 'qwen-code/generated-ui-state': {} } };
  const shown = () => parseToolResult(createShowResult(input));
  const methods = () => bridge.request.mock.calls.map(([request]) => request);

  // 【補足】読み込みのタイムアウトは 35 秒（STATE_LOAD_TIMEOUT_MS）なので、16 秒後の応答でも復元できること。
  // 偽タイマー（useFakeTimers）で時間を進め、request に渡された timeout を使って擬似的なタイムアウトも再現している。
  it('restores state when the host responds after 15 seconds', async () => {
    vi.useFakeTimers();
    try {
      bridge.getHostCapabilities.mockReturnValue(STATE);
      bridge.request.mockImplementationOnce(
        (_request, _schema, options: { timeout: number }) =>
          new Promise((resolve, reject) => {
            const timeout = setTimeout(
              () => reject(new Error('Request timed out')),
              options.timeout,
            );
            setTimeout(() => {
              clearTimeout(timeout);
              resolve({ value: [1] });
            }, 16_000);
          }),
      );
      await Promise.all([
        expect(presentation.stateHost!.load(shown())).resolves.toBe('[1]'),
        vi.advanceTimersByTimeAsync(16_000),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】load は JSON 文字列に変換して返し、save は JSON を解析した値をホストに送る。
  // ホストが保存できる場合、「ページを更新すると未保存の変更は失われる」注意文は保存した時点で取り下げる。
  it('loads through the host and then sends each state to it', async () => {
    bridge.getHostCapabilities.mockReturnValue(STATE);
    bridge.request.mockResolvedValueOnce({ value: { items: [1] } });
    bridge.request.mockResolvedValue({});
    await expect(presentation.stateHost!.load(shown())).resolves.toBe(
      '{"items":[1]}',
    );
    present({});
    presentation.onEvent!({
      id: 'a',
      type: 'click',
      value: '',
      checked: false,
    });
    const localNotice = document.getElementById('local-notice')!;
    expect(localNotice.hidden).toBe(false);
    expect(localNotice.textContent).toBe(
      'Refreshing the page discards unsaved changes.',
    );
    presentation.stateHost!.save('{"items":[1,2]}');
    // The host reports what is kept, so the page-local notice is withdrawn.
    // （保存される内容はホスト側が示すので、ページ内の注意文は取り下げる）
    expect(document.getElementById('local-notice')!.hidden).toBe(true);
    expect(methods()).toEqual([
      { method: 'qwen-code/generated-ui-state/load', params: {} },
      {
        method: 'qwen-code/generated-ui-state/save',
        params: { value: { items: [1, 2] } },
      },
    ]);
  });

  it.each([
    ['the host does not keep state', {}, shown],
    [
      'the result predates card ids',
      STATE,
      () => {
        const { cardId: _cardId, ...recorded } = shown();
        return recorded;
      },
    ],
  ])(
    // 【補足】ホストが状態保存に非対応、または cardId を持たない古い形式の結果では、null で開始し保存もしない
    // （cardId が無いとどのカードの状態か区別できないため）。
    'starts without state and saves nothing when %s',
    async (_name, capabilities, document) => {
      bridge.getHostCapabilities.mockReturnValue(capabilities);
      await expect(
        presentation.stateHost!.load(document()),
      ).resolves.toBeNull();
      presentation.stateHost!.save('1');
      expect(bridge.request).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      'the host fails',
      () => bridge.request.mockRejectedValueOnce(new Error('503')),
    ],
    [
      'the saved value is too large',
      () =>
        bridge.request.mockResolvedValueOnce({ value: 'x'.repeat(16 * 1024) }),
    ],
    // 【補足】読み込みが失敗（ホストのエラー、16 KiB 超）した場合は以後保存しない。
    // 【推測】保存すると、読めなかった既存の状態を上書きして失ってしまうため（main.ts では load 成功時だけ canSaveState が立つ）。
  ])('does not save after a load where %s', async (_name, arrange) => {
    bridge.getHostCapabilities.mockReturnValue(STATE);
    arrange();
    await expect(presentation.stateHost!.load(shown())).rejects.toThrow();
    presentation.stateHost!.save('1');
    expect(bridge.request).toHaveBeenCalledOnce();
  });
});

// 【補足】ViewController から渡された effect（コピー/ダウンロード）を、ホストの機能で実行する処理の検証。
describe('copy and download from a click', () => {
  const copy: UiEffect = { kind: 'copy', text: 'Total: 12.30' };
  const download: UiEffect = {
    kind: 'download',
    filename: 'plans 2026',
    mimeType: 'text/csv',
    text: 'plan,payment',
  };
  const notice = () => document.getElementById('notice')!;

  // 【補足】コピーは独自リクエスト qwen-code/generated-ui-copy/write、ダウンロードは標準の downloadFile で
  // file:/// URI（ファイル名は URL エンコード、拡張子 .csv を付与）として依頼する。
  it('asks the host to perform each effect it offers', async () => {
    bridge.getHostCapabilities.mockReturnValue({
      downloadFile: {},
      experimental: { 'qwen-code/generated-ui-copy': {} },
    });
    ready();
    presentation.onEffect!(copy);
    presentation.onEffect!(download);
    expect(bridge.request).toHaveBeenCalledWith(
      {
        method: 'qwen-code/generated-ui-copy/write',
        params: { text: 'Total: 12.30' },
      },
      expect.anything(),
      expect.anything(),
    );
    expect(bridge.downloadFile).toHaveBeenCalledWith({
      contents: [
        {
          type: 'resource',
          resource: {
            uri: 'file:///plans%202026.csv',
            mimeType: 'text/csv',
            text: 'plan,payment',
          },
        },
      ],
    });
    expect(notice().hidden).toBe(true);
  });

  // 【補足】ファイル名の拡張子は MIME タイプに合わせる。'run.bat' は text/plain なので '.txt' を付ける
  // （【推測】実行ファイルとして扱われないようにするため）。'notes.MD' は大文字小文字を区別せず .md と判定し、そのまま使う。
  it('gives every downloaded name the extension of its type', () => {
    bridge.getHostCapabilities.mockReturnValue({ downloadFile: {} });
    ready();
    for (const filename of ['run.bat', 'notes.MD'])
      presentation.onEffect!({
        kind: 'download',
        filename,
        mimeType: filename === 'run.bat' ? 'text/plain' : 'text/markdown',
        text: 'a',
      });
    expect(
      bridge.downloadFile.mock.calls.map(
        ([params]) =>
          (params as { contents: Array<{ resource: { uri: string } }> })
            .contents[0].resource.uri,
      ),
    ).toEqual(['file:///run.bat.txt', 'file:///notes.MD']);
  });

  // 【補足】対になっていないサロゲート（\uD83D 単独）は encodeURIComponent が例外を投げるので、置換文字 U+FFFD にしてからエンコードする。
  it('encodes a download name containing an unpaired surrogate', () => {
    bridge.getHostCapabilities.mockReturnValue({ downloadFile: {} });
    ready();
    presentation.onEffect!({ ...download, filename: '📈report\uD83D' });
    expect(bridge.downloadFile).toHaveBeenCalledWith({
      contents: [
        {
          type: 'resource',
          resource: {
            uri: `file:///${encodeURIComponent('📈report\uFFFD.csv')}`,
            mimeType: download.mimeType,
            text: download.text,
          },
        },
      ],
    });
  });

  // 【補足】ホストが対応していない effect（ここではコピー）は実行せず、注意文で伝える。対応している effect の実行で注意文は消える。
  it('says so when the host cannot copy or download', () => {
    bridge.getHostCapabilities.mockReturnValue({ downloadFile: {} });
    ready();
    presentation.onEffect!(copy);
    expect(bridge.request).not.toHaveBeenCalled();
    expect(notice().textContent).toBe(
      'This host cannot copy or download from the view.',
    );
    presentation.onEffect!(download);
    expect(notice().hidden).toBe(true);
  });

  // 【補足】effectDropped（値が変わったので古い effect を破棄した）なら、もう一度クリックするよう案内する。
  it('says a dropped effect needs another click', () => {
    ready();
    present({ effectDropped: true });
    expect(notice().textContent).toBe(
      'Nothing was copied or downloaded because the values changed. Click again.',
    );
  });
});
