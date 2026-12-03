// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import type { McpAppMessages } from '../mcpAppHostContext';
import { PromptDispatchCancelledError } from '../utils/promptAdmission';
import {
  readGeneratedUiParameters,
  useMcpAppMessages,
  type McpAppPromptSubmission,
} from './useMcpAppMessages';

// 【補足】このファイルの役割: useMcpAppMessages.tsx の単体テスト。
// MCP App（MCP サーバーが提供し iframe 内で動く埋め込み UI）が「このテキストをチャットに送って」と
// 要求（requestMessage）したときの、確認ダイアログ表示 → ユーザー承認 → セッションへの送信 → 受理確認、
// という一連の状態遷移と、MCP App へ返す結果（{} = 受理 / isError + _meta = 失敗理由）を検証する。
// 重要な観点:
//   1. 送信は高々 1 回（二重送信しない、取り消された要求は後から書き込まない）
//   2. 「送信した」と「daemon が受理した（onAdmitted）」を区別し、受理不明（unknown）を正直に表示する
//   3. 組み込み Generated UI のパラメーター送信だけは確認ダイアログを省略する
// 実際の送信処理（submit）はモックで、submission.onDispatched()/onAdmitted() を呼ぶタイミングを
// テストごとに制御して各状態を作り出す。

// 【補足】React に「テスト環境なので更新は act() で包まれる」と知らせるフラグ（無いと警告が出る）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】setup() で作った React ルートを記録し、afterEach でまとめてアンマウントする。
// フェイクタイマーを使ったテストがあるため、最後に本物のタイマーへ戻す。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
});

// 【補足】外部から resolve/reject できる Promise を作るヘルパー。送信やモデルのターンを
// 「途中で止めた」状態を作り、その間に UI 操作をしてから完了させるために使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】テスト用の環境一式を作るヘルパー:
//   - submit: 実際の送信関数のモック（既定では何もせず解決 = 受理通知なし）
//   - captureOwner/recover: セッション所有者のスナップショット。recover() で所有者が変わった
//     （接続回復などで別の所有者になった）状況を再現し、古い要求の isCurrent() を false にする
//   - Harness: フックを呼び、確認ダイアログ（message.review）を I18nProvider とポータルルートの中に描画する
//   - request(): MCP App からの送信要求を模擬する。既定のテキストには <script> を含め、
//     信頼できない入力がエスケープ表示されるかを確認できるようにしている
//   - button(text): 表示テキストでボタンを探す
function setup() {
  const submit = vi
    .fn<(text: string, options: McpAppPromptSubmission) => Promise<unknown>>()
    .mockResolvedValue(undefined);
  let owner = {};
  let context: McpAppMessages | undefined;
  const captureOwner = () => {
    const captured = owner;
    return { isCurrent: () => captured === owner };
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  function Harness({
    sessionId = 'session-a',
    clientId = 'client-a',
    enabled = true,
    language = 'en' as WebShellLanguage,
  }) {
    const message = useMcpAppMessages({
      sessionId,
      clientId,
      enabled,
      captureOwner,
      submit,
    });
    context = message.context;
    return (
      <I18nProvider language={language}>
        <WebShellPortalRootContext.Provider value={container}>
          {message.review}
        </WebShellPortalRootContext.Provider>
      </I18nProvider>
    );
  }
  const render = (props = {}) => act(() => root.render(<Harness {...props} />));
  render();
  mounted.push({ root, container });
  const request = (
    signal = new AbortController().signal,
    message: {
      resourceUri?: string;
      requiredFeature?: 'generated-ui';
      text?: string;
    } = {},
  ) => {
    let result!: ReturnType<McpAppMessages['requestMessage']>;
    act(() => {
      result = context!.requestMessage({
        serverName: 'trusted-host-server',
        resourceUri: message.resourceUri ?? 'ui://host/resource',
        ...(message.requiredFeature
          ? { requiredFeature: message.requiredFeature }
          : {}),
        text: message.text ?? '<script>untrusted text</script>\nFull message',
        signal,
      });
    });
    return result;
  };
  const button = (text: string) =>
    Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === text,
    )!;
  return {
    submit,
    container,
    render,
    request,
    button,
    context: () => context,
    recover: () => {
      owner = {};
      render();
    },
  };
}

// A refused message reports the host's reason so the App can show it.
// 拒否されたメッセージでは、App 側が表示できるようにホスト側の理由を返す。
const notAccepted = (reason: string) => ({
  isError: true,
  _meta: {
    'qwen-code/message-review': 'failed',
    'qwen-code/message-error': expect.stringContaining(reason),
  },
});

// A review that ended before dispatch reports why nothing was sent.
// 送信前に終わった確認（review）では、何も送られなかった理由（取消/期限切れ/失敗）を返す。
const notSent = (phase: 'cancelled' | 'expired' | 'failed') => ({
  isError: true,
  _meta: { 'qwen-code/message-review': phase },
});

// 【補足】組み込み Generated UI が送る「パラメーターメッセージ」の本文を組み立てる。
// 説明文 + JSON（kind: 'qwen.generated-ui.parameters'、画面の入力値スナップショット等）という形式。
// builtIn は、組み込みのリソース URI と requiredFeature: 'generated-ui' の印を持つ正規の要求。
const parameterMessage = (
  inputs: Record<string, { value: string; checked: boolean }> = {
    people: { value: '7', checked: false },
    annual: { value: 'on', checked: true },
  },
  rejectedEvents = 0,
) =>
  'Continue the analysis using the captured view parameters below.\n\n' +
  JSON.stringify(
    {
      kind: 'qwen.generated-ui.parameters',
      title: 'Bill splitter',
      snapshot: { schemaVersion: 1, documentId: 'g1_doc', inputs },
      rejectedEvents,
    },
    null,
    2,
  );
const parameterText = parameterMessage();
const builtIn = {
  resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
  requiredFeature: 'generated-ui' as const,
  text: parameterText,
};

// 【補足】組み込み Generated UI の「このパラメーターで続ける」操作に関するテスト群。
describe('Generated UI continue action', () => {
  // 【補足】readGeneratedUiParameters が、requiredFeature の印と正しい JSON がそろった場合だけ
  // パラメーターメッセージと認識すること（なりすましや壊れた JSON は対象外）を確認。
  it('recognizes only the built-in parameter message', () => {
    expect(readGeneratedUiParameters(builtIn)).toEqual({
      title: 'Bill splitter',
      documentId: 'g1_doc',
    });
    // Any server can claim the bundled resource URI; only core's mark counts.
    // 同梱のリソース URI はどのサーバーでも名乗れてしまう。信用するのは core が付ける印だけ。
    expect(readGeneratedUiParameters({ text: parameterText })).toBeUndefined();
    expect(
      readGeneratedUiParameters({ ...builtIn, text: 'Fix the view.\n{x' }),
    ).toBeUndefined();
  });

  // 【補足】パラメーターメッセージは確認ダイアログを出さずに送信し、トランスクリプト上では
  // 'generated-ui' 種別の参照（inputAnnotations）としてラベル表示されることを確認。
  it('sends the values without a review dialog, labelled in the transcript', async () => {
    const h = setup();
    h.submit.mockImplementation(async (_text, submission) => {
      submission.onDispatched();
      submission.onAdmitted({ promptId: 'p' });
    });
    const result = h.request(undefined, builtIn);
    expect(await result).toEqual({});
    expect(h.container.querySelector('[role="dialog"]')).toBeNull();
    expect(h.submit).toHaveBeenCalledWith(
      parameterText,
      expect.objectContaining({
        inputAnnotations: [
          {
            type: 'reference',
            start: 0,
            end: parameterText.length,
            text: parameterText,
            reference: {
              id: 'generated-ui:g1_doc',
              kind: 'generated-ui',
              value: 'Interactive view values: Bill splitter',
              serialized: parameterText,
            },
          },
        ],
      }),
    );
    // The slot is free again for the next action.
    // 送信枠（同時に 1 件だけの処理枠）は空き、次の操作を受け付けられる。
    h.submit.mockClear();
    expect(await h.request(undefined, builtIn)).toEqual({});
    expect(h.submit).toHaveBeenCalledOnce();
  });

  // 【補足】送信が拒否された場合、ダイアログを開かずに理由をカード（MCP App 側）へ返すこと。
  it('reports a refusal to the card instead of opening a dialog', async () => {
    const h = setup();
    h.submit.mockRejectedValue(new Error('The session is busy'));
    expect(await h.request(undefined, builtIn)).toEqual(
      notAccepted('The session is busy'),
    );
    expect(h.container.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】受理確認前に App が待つのをやめた（RPC の中断）場合、送信枠を解放して再送できること。
  it('frees the slot when the App stops waiting for an unconfirmed send', async () => {
    const h = setup();
    h.submit.mockImplementation(async (_text, submission) => {
      submission.onDispatched();
      await new Promise(() => undefined);
    });
    const controller = new AbortController();
    const first = h.request(controller.signal, builtIn);
    await act(async () => Promise.resolve());
    await act(async () => controller.abort());
    expect(await first).toEqual({ isError: true });
    // The user retries deliberately after the App's warning.
    // App の警告を見たうえで、ユーザーが意図的に再試行する。
    h.submit.mockImplementation(async (_text, submission) => {
      submission.onDispatched();
      submission.onAdmitted({ promptId: 'p2' });
    });
    expect(await h.request(undefined, builtIn)).toEqual({});
  });

  // 【補足】組み込み App からでもパラメーターメッセージ以外（エラー報告など）は確認ダイアログを出す。
  it('keeps the review dialog for other built-in messages', async () => {
    const h = setup();
    const result = h.request(undefined, {
      ...builtIn,
      text: 'The generated view stopped with this error.',
    });
    expect(h.container.textContent).toContain('Review App message');
    await act(async () => h.button('cancel').click());
    expect(await result).toEqual(notSent('cancelled'));
  });

  // 【補足】URI だけ組み込みを名乗る App には、通常の確認ダイアログ（全文を <pre> で表示）を使い、
  // パラメーター用の表形式表示を使わないこと。
  it('keeps the generic review for an App that only claims the resource URI', () => {
    const h = setup();
    h.request(undefined, {
      resourceUri: 'ui://qwen-code-generated-ui/view-v1.html',
      text: parameterText,
    });
    const dialog = h.container.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).not.toContain('Continue with these parameters');
    expect(dialog.querySelector('table')).toBeNull();
    expect(dialog.querySelector('details')).toBeNull();
    expect(dialog.querySelector('pre')?.textContent).toBe(parameterText);
  });
});

// 【補足】一般の MCP App からのメッセージ送信要求に対する確認ダイアログと送信状態遷移のテスト群。
describe('MCP App host message review', () => {
  // 【補足】ポータル内に描画されるダイアログでも、ホスト側の言語設定（ここでは簡体字中国語）が使われること。
  it('uses the host language inside the portal', async () => {
    const h = setup();
    h.render({ language: 'zh-CN' });
    const result = h.request();
    expect(h.container.textContent).toContain('审阅 App 消息');
    expect(h.container.textContent).toContain('目标会话');
    await act(async () => h.button('取消').click());
    expect(await result).toEqual(notSent('cancelled'));
  });
  // 【補足】正常系の流れを確認する:
  //   1. 要求直後は送信せず、サーバー名・URI・セッション ID・全文（<script> はタグとして解釈されず文字列表示）を見せる
  //   2. 「Send to session」を 2 回押しても submit は 1 回だけ
  //   3. onDispatched（送信済み）ではまだ結果を返さず、onAdmitted（daemon の受理通知）で {} を返す
  //   4. モデルのターン完了は待たない（後でモデルが失敗しても「受理された」表示のまま）
  it('waits for host confirmation and resolves at the real receipt, before turn completion', async () => {
    const modelTurn = deferred<unknown>();
    const h = setup();
    h.submit.mockReturnValue(modelTurn.promise);
    const result = h.request();
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    expect(h.submit).not.toHaveBeenCalled();
    expect(h.container.textContent).toContain('trusted-host-server');
    expect(h.container.textContent).toContain('ui://host/resource');
    expect(h.container.textContent).toContain('session-a');
    expect(h.container.querySelector('pre')?.textContent).toBe(
      '<script>untrusted text</script>\nFull message',
    );
    expect(h.container.querySelector('script')).toBeNull();
    await act(async () => {
      const send = h.button('Send to session');
      send.click();
      send.click();
    });
    expect(h.submit).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    const submission = h.submit.mock.calls[0][1];
    act(() => submission.onDispatched());
    expect(settled).toBe(false);
    await act(async () =>
      submission.onAdmitted({ promptId: 'real-daemon-receipt' }),
    );
    expect(await result).toEqual({});
    expect(h.container.textContent).toContain('real-daemon-receipt');
    expect(h.container.textContent).toContain('Analysis may still be running');
    await act(async () => modelTurn.reject(new Error('later model failure')));
    expect(h.container.textContent).toContain('The session accepted');
  });

  // 【補足】確認中に 2 件目の要求が来たら failed で拒否し、キャンセル時は一度も送信しないこと。
  it('rejects duplicate reviews and cancels with zero submissions', async () => {
    const h = setup();
    const first = h.request();
    expect(await h.request()).toEqual(notSent('failed'));
    await act(async () => h.button('cancel').click());
    expect(await first).toEqual(notSent('cancelled'));
    expect(h.submit).not.toHaveBeenCalled();
    expect(h.container.querySelector('[role="dialog"]')).toBeNull();
  });

  // 【補足】送信の非同期準備中に、キャンセル・RPC 中断・所有者回復・セッション/クライアント変更・切断の
  // いずれかが起きたら、その要求は無効になり（isCurrent() が false）、準備完了後も遅れて書き込まないこと。
  // 古い要求が別セッションに送られてしまう事故を防ぐための検証。
  it.each(['cancel', 'rpc', 'recovery', 'session', 'client', 'disconnected'])(
    'invalidates async preparation on %s without a late write',
    async (reason) => {
      const h = setup();
      const gate = deferred<void>();
      const writes = vi.fn();
      h.submit.mockImplementation(async (_text, submission) => {
        await gate.promise;
        if (!submission.isCurrent() || submission.signal.aborted) return;
        submission.onDispatched();
        writes();
        submission.onAdmitted({ promptId: 'unexpected' });
      });
      const rpc = new AbortController();
      const result = h.request(rpc.signal);
      await act(async () => h.button('Send to session').click());
      await act(async () => {
        if (reason === 'cancel') h.button('cancel').click();
        if (reason === 'rpc') rpc.abort();
        if (reason === 'recovery') h.recover();
        if (reason === 'session') {
          h.render({ sessionId: 'session-b' });
        }
        if (reason === 'client') h.render({ clientId: 'client-b' });
        if (reason === 'disconnected') h.render({ enabled: false });
      });
      if (reason === 'session') h.render({ sessionId: 'session-a' });
      expect(await result).toEqual(notSent('cancelled'));
      await act(async () => gate.resolve());
      expect(writes).not.toHaveBeenCalled();
      expect(h.submit).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】送信後に App 側が中断した場合: 受理不明（Acceptance could not be confirmed）として表示を残し、
  // その間の新しい要求は拒否、再送もしない。遅れて受理通知が来たら表示を「受理済み」に更新するが、
  // App へはすでに返した結果（isError）は変わらない。
  it('keeps an unknown receipt visible after card cancellation and never resubmits', async () => {
    const h = setup();
    const turn = deferred<void>();
    h.submit.mockImplementation(async (_text, submission) => {
      submission.onDispatched();
      await turn.promise;
    });
    const rpc = new AbortController();
    const result = h.request(rpc.signal);
    const settled = vi.fn();
    void result.then(settled);
    await act(async () => h.button('Send to session').click());
    await act(async () => rpc.abort());
    expect(await result).toEqual({ isError: true });
    expect(settled).toHaveBeenCalledOnce();
    expect(h.container.textContent).toContain(
      'Acceptance could not be confirmed',
    );
    expect(h.container.textContent).toContain('session-a');
    expect(await h.request()).toEqual(notSent('failed'));
    expect(h.submit).toHaveBeenCalledTimes(1);
    await act(async () =>
      h.submit.mock.calls[0][1].onAdmitted({ promptId: 'late-real-receipt' }),
    );
    expect(h.container.textContent).toContain('The session accepted');
    expect(h.container.textContent).toContain('late-real-receipt');
    expect(await result).toEqual({ isError: true });
    await act(async () => turn.resolve());
  });

  // 【補足】受理待ちが 90 秒のタイムアウトか「待つのをやめる」操作で打ち切られても、App の RPC が
  // 終わるまで結果は返さない。RPC が終わったら isError で返し、ダイアログを閉じた後は新しい要求を
  // 受け付ける。古い要求の遅い受理通知が新しいダイアログに混ざらないことも確認する。
  it.each(['timeout', 'stop waiting'])(
    'releases an unknown request after %s when the App RPC ends',
    async (reason) => {
      vi.useFakeTimers();
      const h = setup();
      const turn = deferred<void>();
      h.submit.mockImplementation(async (_text, submission) => {
        submission.onDispatched();
        await turn.promise;
      });
      const rpc = new AbortController();
      const settled = vi.fn();
      const result = h.request(rpc.signal);
      void result.then(settled);
      await act(async () => h.button('Send to session').click());
      await act(async () => {
        if (reason === 'timeout') vi.advanceTimersByTime(90_000);
        else h.button('Stop waiting for receipt').click();
      });
      expect(settled).not.toHaveBeenCalled();
      await act(async () => rpc.abort());
      expect(settled).toHaveBeenCalledWith({ isError: true });
      expect(h.container.textContent).toContain(
        'Acceptance could not be confirmed',
      );
      await act(async () => h.button('close').click());
      const next = h.request();
      expect(h.container.textContent).toContain('Review the full message');
      await act(async () =>
        h.submit.mock.calls[0][1].onAdmitted({ promptId: 'late-old-receipt' }),
      );
      expect(h.container.textContent).not.toContain('late-old-receipt');
      expect(h.container.textContent).toContain('Review the full message');
      expect(h.submit).toHaveBeenCalledOnce();
      await act(async () => h.button('cancel').click());
      expect(await next).toEqual(notSent('cancelled'));
      await act(async () => turn.resolve());
    },
  );

  // 【補足】送信失敗の分類: DaemonHttpError（413 など明確な拒否）なら「受理されなかった」と理由付きで報告し、
  // 応答が失われた一般エラーなら「受理されたか不明」と報告する（実際は届いている可能性があるため）。
  it.each([false, true])(
    'classifies dispatch failure using the real rejection boundary (definite=%s)',
    async (definite) => {
      const h = setup();
      h.submit.mockImplementation(async (_text, submission) => {
        submission.onDispatched();
        throw definite
          ? new DaemonHttpError(413, undefined, 'too large')
          : new Error('response lost');
      });
      const result = h.request();
      await act(async () => h.button('Send to session').click());
      expect(await result).toEqual(
        definite ? notAccepted('too large') : { isError: true },
      );
      expect(h.container.textContent).toContain(
        definite
          ? 'The message was not accepted'
          : 'Acceptance could not be confirmed',
      );
      expect(h.container.querySelector('pre')).not.toBeNull();
      if (definite) expect(h.container.textContent).toContain('too large');
      expect(h.submit).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】submit が onDispatched も onAdmitted も呼ばずに終わった場合は成功扱いにせず、送信前の取消とみなす。
  it('does not treat a resolved send without an admission callback as success', async () => {
    const h = setup();
    const result = h.request();
    await act(async () => h.button('Send to session').click());
    expect(await result).toEqual(notSent('cancelled'));
    expect(h.container.textContent).toContain('Cancelled before sending');
  });

  // 【補足】送信済み（onDispatched）だが受理通知なしで submit が終わった場合は「受理不明」として扱う。
  it('settles a finished submission without a receipt as unknown after dispatch', async () => {
    const h = setup();
    h.submit.mockImplementation(async (_text, submission) => {
      submission.onDispatched();
    });
    const result = h.request();
    await act(async () => h.button('Send to session').click());
    expect(await result).toEqual({ isError: true });
    expect(h.container.textContent).toContain(
      'Acceptance could not be confirmed',
    );
    expect(await h.request()).toEqual(notSent('failed'));
  });

  // 【補足】送信前にホストが拒否した場合（例: セッションが処理中）は「受理されなかった」と理由を表示し、
  // 「受理不明」とは表示しないこと。
  it('shows a host refusal before dispatch as a failed review with its reason', async () => {
    const h = setup();
    h.submit.mockRejectedValue(new Error('The session is busy'));
    const result = h.request();
    await act(async () => h.button('Send to session').click());
    expect(await result).toEqual(notAccepted('The session is busy'));
    expect(h.container.textContent).toContain('The message was not accepted');
    expect(h.container.textContent).toContain('The session is busy');
    expect(h.container.textContent).not.toContain(
      'Acceptance could not be confirmed',
    );
  });

  // 【補足】送信済みの要求を「待つのをやめる」で打ち切った後も、送信先セッションと本文を表示し続ける
  // （ユーザーが何を送ったか確認できるように）。その後の応答喪失は isError として返す。
  it('keeps the original session and text when the user stops waiting for a dispatched request', async () => {
    const h = setup();
    const pending = deferred<void>();
    h.submit.mockImplementation(async (_text, submission) => {
      submission.onDispatched();
      await pending.promise;
    });
    const result = h.request();
    const settled = vi.fn();
    void result.then(settled);
    await act(async () => h.button('Send to session').click());
    await act(async () => h.button('Stop waiting for receipt').click());
    expect(settled).not.toHaveBeenCalled();
    expect(h.container.textContent).toContain(
      'Acceptance could not be confirmed',
    );
    expect(h.container.textContent).toContain('session-a');
    expect(h.container.querySelector('pre')?.textContent).toBe(
      '<script>untrusted text</script>\nFull message',
    );
    expect(await h.request()).toEqual(notSent('failed'));
    await act(async () => pending.reject(new Error('lost response')));
    expect(await result).toEqual({ isError: true });
    expect(h.submit).toHaveBeenCalledTimes(1);
  });

  // 【補足】Escape キーで確認ダイアログを閉じると取消扱いになり、送信されないこと。
  it('supports keyboard cancellation in the host portal', async () => {
    const h = setup();
    const result = h.request();
    expect(h.container.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(await result).toEqual(notSent('cancelled'));
    expect(h.submit).not.toHaveBeenCalled();
  });

  // 【補足】確認ダイアログを 90 秒放置すると期限切れ（expired）になり、送信しないこと。
  // vi.useFakeTimers() で時間を進めて検証する。
  it('expires review at 90 seconds without sending', async () => {
    vi.useFakeTimers();
    const h = setup();
    const result = h.request();
    await act(async () => vi.advanceTimersByTime(90_000));
    expect(await result).toEqual(notSent('expired'));
    expect(h.container.textContent).toContain('Review expired before sending');
    expect(h.submit).not.toHaveBeenCalled();
  });

  // 【補足】受理後に iframe（RPC）が閉じたりダイアログを閉じたりしても、受理済みの処理は取り消さないこと。
  it('does not cancel accepted work when the iframe or review closes', async () => {
    const h = setup();
    const turn = deferred<void>();
    h.submit.mockImplementation(async (_text, submission) => {
      submission.onDispatched();
      submission.onAdmitted({ promptId: 'p' });
      await turn.promise;
    });
    const rpc = new AbortController();
    const result = h.request(rpc.signal);
    await act(async () => h.button('Send to session').click());
    expect(await result).toEqual({});
    await act(async () => {
      rpc.abort();
      h.button('close').click();
    });
    expect(h.submit).toHaveBeenCalledTimes(1);
    await act(async () => turn.resolve());
  });

  // 【補足】切断中（enabled=false）でも requestMessage 関数の参照は変わらない（MCP App 側への再通知を避ける）が、
  // 新しい要求は拒否する。clientId が空になると context 自体が無くなる（機能を提供しない）。
  it('keeps capability stable while disconnected but refuses new requests', async () => {
    const h = setup();
    expect(h.context()).toMatchObject({
      sessionId: 'session-a',
    });
    const requestMessage = h.context()!.requestMessage;
    h.render({ enabled: false });
    expect(h.context()!.requestMessage).toBe(requestMessage);
    expect(await h.request()).toEqual(notSent('failed'));
    expect(h.submit).not.toHaveBeenCalled();
    h.render({ clientId: '' });
    expect(h.context()).toBeUndefined();
  });

  // 【補足】App の RPC が生きている間は、待機打ち切り・タイムアウト・切断の後でも遅れて届いた受理通知を
  // 受け取り、その時点で {} を返すこと（モデルのターン完了は待たない）。
  it.each(['stop waiting', 'timeout', 'disconnect'])(
    'waits for a late receipt after %s and settles before the turn completes',
    async (reason) => {
      vi.useFakeTimers();
      const h = setup();
      const turn = deferred<void>();
      h.submit.mockImplementation(async (_text, submission) => {
        submission.onDispatched();
        await turn.promise;
      });
      const result = h.request();
      const settled = vi.fn();
      void result.then(settled);
      await act(async () => h.button('Send to session').click());
      await act(async () => {
        if (reason === 'timeout') vi.advanceTimersByTime(90_000);
        else if (reason === 'disconnect') h.render({ enabled: false });
        else h.button('Stop waiting for receipt').click();
      });
      expect(h.container.textContent).toContain(
        'Acceptance could not be confirmed',
      );
      expect(settled).not.toHaveBeenCalled();
      expect(await h.request()).toEqual(notSent('failed'));
      await act(async () =>
        h.submit.mock.calls[0][1].onAdmitted({ promptId: 'late-receipt' }),
      );
      expect(await result).toEqual({});
      expect(h.container.textContent).toContain('late-receipt');
      expect(h.submit).toHaveBeenCalledOnce();
      await act(async () => turn.resolve());
    },
  );

  // 【補足】受理不明のダイアログを閉じた後に受理通知が届いても、ダイアログを再表示しないこと。
  it('does not reopen a dismissed unknown review when its receipt arrives', async () => {
    const h = setup();
    const turn = deferred<void>();
    h.submit.mockImplementation(async (_text, submission) => {
      submission.onDispatched();
      await turn.promise;
    });
    const result = h.request();
    await act(async () => h.button('Send to session').click());
    await act(async () => h.button('Stop waiting for receipt').click());
    await act(async () => h.button('close').click());
    await act(async () =>
      h.submit.mock.calls[0][1].onAdmitted({ promptId: 'late' }),
    );
    expect(await result).toEqual({});
    expect(h.container.querySelector('[role="dialog"]')).toBeNull();
    const next = h.request();
    expect(h.container.textContent).toContain('Review the full message');
    await act(async () => h.button('cancel').click());
    expect(await next).toEqual(notSent('cancelled'));
    await act(async () => turn.resolve());
  });

  // 【補足】確認期限（90 秒）の直前に送信した場合、受理待ちには新たな待ち時間が与えられ、
  // 確認の期限切れに巻き込まれないこと（89 秒 + 2 秒経過でも「待機中」のまま）。
  it('starts a fresh bounded admission wait after reviewing near expiry', async () => {
    vi.useFakeTimers();
    const h = setup();
    const turn = deferred<void>();
    h.submit.mockImplementation(async (_text, submission) => {
      submission.onDispatched();
      await turn.promise;
    });
    const result = h.request();
    await act(async () => vi.advanceTimersByTime(89_000));
    await act(async () => h.button('Send to session').click());
    await act(async () => vi.advanceTimersByTime(2_000));
    expect(h.container.textContent).toContain('Waiting for the session');
    await act(async () =>
      h.submit.mock.calls[0][1].onAdmitted({ promptId: 'p' }),
    );
    expect(await result).toEqual({});
    await act(async () => turn.resolve());
  });

  // 【補足】PromptDispatchCancelledError（送信直前に確実に取り消された）は、送信を試みたかに関係なく
  // 「送信前に取消」と表示し、内部的な理由文は表示しないこと。
  it.each([false, true])(
    'shows a definite veto as cancelled after previous attempt=%s',
    async (attempted) => {
      const h = setup();
      h.submit.mockImplementation(async (_text, submission) => {
        if (attempted) submission.onDispatched();
        throw new PromptDispatchCancelledError('Session client changed');
      });
      const result = h.request();
      await act(async () => h.button('Send to session').click());
      expect(await result).toEqual(notSent('cancelled'));
      expect(h.container.textContent).toContain('Cancelled before sending');
      expect(h.container.textContent).not.toContain(
        'Acceptance could not be confirmed',
      );
      expect(h.container.textContent).not.toContain('Session client changed');
      const next = h.request();
      await act(async () => h.button('cancel').click());
      expect(await next).toEqual(notSent('cancelled'));
    },
  );

  // 【補足】HTTP ステータス別の分類: 4xx は daemon が明確に拒否したので「受理されなかった」、
  // 5xx はサーバー側で処理されたか分からないので「受理不明」として報告する。
  it.each([403, 404, 409, 500, 503])(
    'reports HTTP %s admission accurately',
    async (status) => {
      const h = setup();
      h.submit.mockImplementation(async (_text, submission) => {
        submission.onDispatched();
        throw new DaemonHttpError(
          status,
          undefined,
          'daemon rejected this request',
        );
      });
      const result = h.request();
      await act(async () => h.button('Send to session').click());
      expect(await result).toEqual(
        status < 500
          ? notAccepted('daemon rejected this request')
          : { isError: true },
      );
      expect(h.container.textContent).toContain(
        status < 500
          ? 'The message was not accepted'
          : 'Acceptance could not be confirmed',
      );
      if (status < 500)
        expect(h.container.textContent).toContain(
          'daemon rejected this request',
        );
    },
  );
});
