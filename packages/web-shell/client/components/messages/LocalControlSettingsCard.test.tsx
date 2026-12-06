// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  DaemonAvailability,
  DaemonUnavailableError,
  createDaemonClient,
  registerDaemonAvailability,
} from '../../daemon/availability.js';
import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import { I18nProvider } from '../../i18n';
import { LocalControlSettingsCard } from './LocalControlSettingsCard';

// 【補足】このファイルの役割: LocalControlSettingsCard（ワークスペースの「ローカル制御」の
// 有効/無効を表示・切り替える設定カード、./LocalControlSettingsCard.tsx）と、
// デーモン（daemon: バックグラウンドで動く qwen サーバー）の可用性監視
// （../../daemon/availability.js の DaemonAvailability）との連携を検証する。
// - デーモンがオフラインの間はボタンを無効化し、REST リクエストを送らないこと。
// - 復旧したら GET で状態を読み直すが、オフライン中のクリック（POST 書き込み）は再送しないこと。
// - デーモン到達不可エラー（DaemonUnavailableError）を中国語 UI で正しくローカライズ表示すること。
// より細かい DOM 挙動は LocalControlSettingsCard.dom.test.tsx 側でテストしている。

// 【補足】useWorkspace() フックをモックし、fixture.workspace に入れた
// { baseUrl, client } をそのまま返させる。テストごとに差し替えられるよう、
// vi.hoisted() で mock 工場関数より先にオブジェクトを用意している。
const fixture = vi.hoisted(() => ({
  workspace: {} as Record<string, unknown>,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => fixture.workspace,
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】active=false/true の両方で同じシナリオを回す（it.each は JUnit の @ParameterizedTest 相当）。
// シナリオの流れ:
//   1. healthy=false（fetch が TypeError で失敗）の状態でマウント → ボタン無効、リクエスト 0 回。
//   2. healthy=true にして可用性チェック → GET が 1 回走り、ボタン有効・エラー表示なし。
//   3. 再びオフライン → ボタン無効。この状態でクリックしても何も送らず、エラーも出ない。
//      60 秒タイマーを進めても（偽タイマー vi.useFakeTimers）リトライ送信は起きない。
//   4. 再復旧 → GET がもう 1 回だけ走る（計 2 回）。全リクエストが GET であり、
//      オフライン中のクリックが POST として後から「再生（replay）」されていないことを確認する。
// 【補足】nativeFetch は URL のパスで /health, /capabilities, /workspace/local-control を
// 振り分ける簡易フェイクサーバー。想定外のパスは例外にしてテストの見落としを防ぐ。
it.each([false, true])(
  'loads cached active=%s after an offline mount and reloads on recovery without replaying writes',
  async (active) => {
    vi.useFakeTimers();
    const baseUrl = 'https://local-control.example';
    let healthy = false;
    const nativeFetch = vi.fn(async (input: RequestInfo | URL) => {
      if (!healthy) throw new TypeError('offline');
      const path = new URL(String(input)).pathname;
      if (path === '/health') return Response.json({ status: 'ok' });
      if (path === '/capabilities') return Response.json({ features: [] });
      if (path === '/workspace/local-control') {
        return Response.json({ active, interfaces: [] });
      }
      throw new Error(`Unexpected path: ${path}`);
    });
    const availability = new DaemonAvailability(
      baseUrl,
      undefined,
      nativeFetch,
    );
    const unregister = registerDaemonAvailability(
      baseUrl,
      undefined,
      availability,
    );
    const client = createDaemonClient(
      { baseUrl, fetch: nativeFetch },
      availability,
    );
    const request = vi.spyOn(client, 'requestRest');
    fixture.workspace = { baseUrl, client };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await availability.check(true);
      await act(async () => {
        root.render(
          <DaemonAvailabilityContext.Provider value={availability}>
            <I18nProvider language="en">
              <LocalControlSettingsCard />
            </I18nProvider>
          </DaemonAvailabilityContext.Provider>,
        );
      });
      expect(container.querySelector('button')?.disabled).toBe(true);
      expect(request).not.toHaveBeenCalled();

      healthy = true;
      await act(async () => availability.check(true));
      expect(container.querySelector('button')?.disabled).toBe(false);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(request).toHaveBeenCalledTimes(1);

      healthy = false;
      await act(async () => availability.check(true));
      expect(container.querySelector('button')?.disabled).toBe(true);
      await act(async () => container.querySelector('button')?.click());
      expect(container.querySelector('[role="alert"]')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(request).toHaveBeenCalledTimes(1);
      healthy = true;
      await act(async () => availability.check(true));
      expect(request).toHaveBeenCalledTimes(2);
      expect(
        request.mock.calls.every(
          ([path, init]) =>
            path === '/workspace/local-control' && init?.method === 'GET',
        ),
      ).toBe(true);
      expect(container.querySelector('button')?.disabled).toBe(false);
    } finally {
      await act(async () => root.unmount());
      unregister();
      availability.dispose();
      client.dispose();
      vi.useRealTimers();
    }
  },
);

// 【補足】読み込み（GET）と切り替え（POST）のどちらで DaemonUnavailableError が起きても、
// zh-CN ロケールではアラートに「无法连接服务。」（サービスに接続できません）が表示されることを検証する。
// requestRest をスパイして既定では正常応答を返し、mockRejectedValueOnce で 1 回だけ失敗させる。
// `as const` は配列要素の型を string ではなく 'GET' | 'POST' のリテラル型にする TypeScript の構文。
it.each(['GET', 'POST'] as const)(
  'localizes a %s gate rejection in Chinese',
  async (method) => {
    const client = createDaemonClient({
      baseUrl: 'https://local-control-rejection.example',
      fetch: vi.fn(),
    });
    const request = vi
      .spyOn(client, 'requestRest')
      .mockResolvedValue(Response.json({ active: false, interfaces: [] }));
    if (method === 'GET')
      request.mockRejectedValueOnce(new DaemonUnavailableError());
    fixture.workspace = {
      baseUrl: 'https://local-control-rejection.example',
      client,
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          <I18nProvider language="zh-CN">
            <LocalControlSettingsCard />
          </I18nProvider>,
        ),
      );
      if (method === 'POST') {
        expect(container.querySelector('button')?.disabled).toBe(false);
        request.mockRejectedValueOnce(new DaemonUnavailableError());
        await act(async () => container.querySelector('button')?.click());
      }
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        '无法连接服务。',
      );
    } finally {
      await act(async () => root.unmount());
      client.dispose();
    }
  },
);
