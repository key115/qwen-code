// 【補足】このファイルの役割: MCP App（MCP サーバーが提供する UI リソースを、ブラウザ等の
// クライアントが表示したもの）からのツール呼び出し（bridge.callMcpAppTool()）を検証するテスト。
// - ブリッジは拡張メソッド 'qwen/session/mcp-app/call' でエージェントにツール実行を依頼し、中断時は
//   'qwen/session/mcp-app/cancel' を送る（本体は session-control-plane.ts の callMcpAppTool()）。
// - ツール実行中にエージェントが出す権限要求（requestPermission）のうち `_meta.mcpAppCallId` を
//   持つものは「App 由来」として扱われ、呼び出し元クライアントに紐付けられる（bridgeClient.ts の
//   requestPermission()）。
// - 検証の観点: (1) 呼び出しの所有者（clientId）の確認、(2) 中断・ターンキャンセル時に App 由来の
//   権限要求だけを取り消す、(3) App 由来の権限要求がセッションの保留上限を食い尽くしてモデル側の
//   権限要求を締め出さない（容量の予約）。
// 【補足】makeChannel() の extMethodImpl は偽エージェントが拡張メソッドを受けたときの応答を差し替える
// フック、handle.agentConnection はエージェント側から ACP 要求（requestPermission など）を送るための接続。
import { describe, expect, it, vi } from 'vitest';
import type { RequestPermissionResponse } from '@agentclientprotocol/sdk';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

// 【補足】テスト用の MCP App ツール呼び出し要求（サーバー名・UI リソース URI・ツール名・引数）。
const input = {
  serverName: 'tableau',
  resourceUri: 'ui://app',
  name: 'get-embed-token',
  arguments: {},
};

describe('MCP App call ownership', () => {
  // 【補足】セッションの所有クライアント以外（clientId: 'foreign'）からの呼び出しは拒否され、しかも
  // エージェントへの 'qwen/session/mcp-app/call' 自体が送られないことを確認する。正しい clientId なら
  // エージェントの生の結果（`_meta.token` のような App 専用の値を含む）がそのまま呼び出し元に返る。
  it('rejects foreign client ids and returns the raw result only to the caller', async () => {
    const raw = { content: [], _meta: { token: 'RAW_PRIVATE' } };
    const ext = vi.fn(async (method: string) =>
      method === 'qwen/session/mcp-app/call' ? raw : {},
    );
    const handle = makeChannel({ extMethodImpl: ext });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        bridge.callMcpAppTool(
          session.sessionId,
          input,
          new AbortController().signal,
          { clientId: 'foreign' },
        ),
      ).rejects.toThrow();
      expect(
        ext.mock.calls.filter(
          ([method]) => method === 'qwen/session/mcp-app/call',
        ),
      ).toHaveLength(0);
      await expect(
        bridge.callMcpAppTool(
          session.sessionId,
          input,
          new AbortController().signal,
          { clientId: session.clientId! },
        ),
      ).resolves.toEqual(raw);
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】App 呼び出しを AbortSignal で中断したときの検証:
  // 1. App 由来の権限要求（mcpAppCallId 付き）は cancelled で解決される。
  // 2. 同時に保留中のモデル由来の権限要求（'model-call'）は残る（保留数 2 → 1）。
  // 3. 中断後に同じ callId で届いた遅れた権限要求も cancelled になる。
  // 4. 残ったモデル側の要求には通常どおり respondToPermission() で応答できる。
  // finish は 'qwen/session/mcp-app/call' の保留 Promise を外から解決するためのハンドルで、
  // cancel を受けたら結果を返して呼び出しを終わらせている。
  it('cancels only the App permission on abort and rejects late requests', async () => {
    let callId = '';
    let sessionId = '';
    let finish!: (value: Record<string, unknown>) => void;
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === 'qwen/session/mcp-app/call') {
          callId = String(params['callId']);
          sessionId = String(params['sessionId']);
          return new Promise((resolve) => {
            finish = resolve;
          });
        }
        if (method === 'qwen/session/mcp-app/cancel') finish?.({ content: [] });
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const controller = new AbortController();
      const pending = bridge.callMcpAppTool(
        session.sessionId,
        input,
        controller.signal,
        { clientId: session.clientId! },
      );
      await vi.waitFor(() => expect(callId).not.toBe(''));
      const request = () =>
        handle.agentConnection.requestPermission({
          sessionId,
          toolCall: { toolCallId: callId, title: 'App token' },
          options: [
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
          ],
          _meta: { mcpAppCallId: callId },
        });
      const permission = request();
      const modelPermission = handle.agentConnection.requestPermission({
        sessionId,
        toolCall: { toolCallId: 'model-call', title: 'Model tool' },
        options: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        ],
      });
      await vi.waitFor(() => expect(bridge.pendingPermissionCount).toBe(2));
      controller.abort();
      await expect(permission).resolves.toMatchObject({
        outcome: { outcome: 'cancelled' },
      });
      await pending;
      expect(bridge.pendingPermissionCount).toBe(1);
      await expect(request()).resolves.toMatchObject({
        outcome: { outcome: 'cancelled' },
      });
      const remaining =
        bridge.getSessionSummary(sessionId).pendingInteractions?.[0];
      expect(remaining).toBeDefined();
      expect(
        bridge.respondToPermission(
          remaining!.requestId,
          {
            outcome: { outcome: 'selected', optionId: 'allow' },
          },
          { clientId: session.clientId! },
        ),
      ).toBe(true);
      await expect(modelPermission).resolves.toMatchObject({
        outcome: { outcome: 'selected', optionId: 'allow' },
      });
    } finally {
      await bridge.shutdown();
    }
  });

  // 【補足】bridge.cancelSession()（セッションのターンのキャンセル）でも、保留中の App 由来の権限要求が
  // cancelled で解決され、保留数・pendingInteractionCount が 0 に戻ることを確認する。
  it('resolves an App permission as cancelled when the session turn is cancelled', async () => {
    let callId = '';
    let sessionId = '';
    let finish!: (value: Record<string, unknown>) => void;
    const handle = makeChannel({
      extMethodImpl: async (method, params) => {
        if (method === 'qwen/session/mcp-app/call') {
          callId = String(params['callId']);
          sessionId = String(params['sessionId']);
          return new Promise((resolve) => {
            finish = resolve;
          });
        }
        return {};
      },
    });
    const bridge = makeBridge({ channelFactory: async () => handle.channel });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const pending = bridge.callMcpAppTool(
        session.sessionId,
        input,
        new AbortController().signal,
        { clientId: session.clientId! },
      );
      await vi.waitFor(() => expect(callId).not.toBe(''));
      const permission = handle.agentConnection.requestPermission({
        sessionId,
        toolCall: { toolCallId: callId, title: 'App token' },
        options: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        ],
        _meta: { mcpAppCallId: callId },
      });
      await vi.waitFor(() => expect(bridge.pendingPermissionCount).toBe(1));

      await bridge.cancelSession(sessionId);

      await expect(permission).resolves.toMatchObject({
        outcome: { outcome: 'cancelled' },
      });
      expect(bridge.pendingPermissionCount).toBe(0);
      expect(bridge.getSessionSummary(sessionId).pendingInteractionCount).toBe(
        0,
      );
      finish({ content: [] });
      await pending;
    } finally {
      await bridge.shutdown();
    }
  });
});

// 【補足】権限要求の選択肢（「1 回だけ許可」のみ）。`as const` でリテラル型 'allow_once' に固定する。
const options = [
  { optionId: 'allow', name: 'Allow once', kind: 'allow_once' as const },
];

describe('App permission capacity', () => {
  // 【補足】セッションあたりの保留上限（totalCap: 既定 64、2、1）ごとに、App 由来の権限要求の容量予約を
  // 検証する（bridgeClient.ts で App 由来は min(8, 上限 − 1) 件までに制限される）:
  // 1. App 呼び出しが上限いっぱいの権限要求を同時に出す。上限を超えた分は cancelled になる。
  // 2. その状態でもモデル由来の権限要求は受け付けられ、許可で解決できる（モデル用に 1 枠残されている）。
  // 3. App 由来の保留数は min(8, totalCap − 1) で、上限未満であること。
  // 4. 中断後は保留数が 0 に戻り、次の App 呼び出しで再び権限要求を出せる（容量が回復する）。
  //    ただし totalCap = 1 では App 用の枠が 0 なので、次の呼び出しも cancelled → isError: true になる。
  // `ReturnType<typeof makeChannel>` は関数の戻り値の型を取り出すユーティリティ型。extMethodImpl の中で
  // handle 自身を参照するため、変数に型注釈を付けている。
  it.each([64, 2, 1])(
    'reserves model capacity with total cap %i and recovers App capacity after abort',
    async (totalCap) => {
      let permissionsPerCall = totalCap;
      let cancelled = 0;
      const handle: ReturnType<typeof makeChannel> = makeChannel({
        extMethodImpl: async (method, params) => {
          if (method !== 'qwen/session/mcp-app/call') return {};
          const callId = String(params['callId']);
          const results: RequestPermissionResponse[] = await Promise.all(
            Array.from({ length: permissionsPerCall }, async (_, i) => {
              const result = await handle.agentConnection.requestPermission({
                sessionId: String(params['sessionId']),
                toolCall: { toolCallId: callId, title: `App permission ${i}` },
                options,
                _meta: { mcpAppCallId: callId },
              });
              if (result.outcome.outcome === 'cancelled') cancelled += 1;
              return result;
            }),
          );
          return {
            content: [],
            isError: results.some((r) => r.outcome.outcome === 'cancelled'),
          };
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        ...(totalCap === 64
          ? {}
          : { maxPendingPermissionsPerSession: totalCap }),
      });
      const abort = new AbortController();
      let pending: Promise<unknown> | undefined;
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        pending = bridge.callMcpAppTool(
          session.sessionId,
          input,
          abort.signal,
          { clientId: session.clientId! },
        );
        await vi.waitFor(() =>
          expect(bridge.pendingPermissionCount + cancelled).toBe(totalCap),
        );

        let modelResolved = false;
        const model = handle.agentConnection
          .requestPermission({
            sessionId: session.sessionId,
            toolCall: {
              toolCallId: 'model-call',
              title: 'Primary model permission',
            },
            options,
          })
          .then((value) => {
            modelResolved = true;
            return value;
          });
        const findModel = () =>
          bridge
            .getSessionSummary(session.sessionId)
            .pendingInteractions?.find(
              (p) =>
                p.kind === 'permission' &&
                p.action?.title === 'Primary model permission',
            );
        await vi.waitFor(() =>
          expect(modelResolved || !!findModel()).toBe(true),
        );
        const modelRequest = findModel();
        if (modelRequest)
          expect(
            bridge.respondToPermission(
              modelRequest.requestId,
              { outcome: { outcome: 'selected', optionId: 'allow' } },
              { clientId: session.clientId! },
            ),
          ).toBe(true);
        await expect(model).resolves.toMatchObject({
          outcome: { outcome: 'selected', optionId: 'allow' },
        });
        expect(bridge.pendingPermissionCount).toBe(Math.min(8, totalCap - 1));
        expect(bridge.pendingPermissionCount).toBeLessThan(totalCap);

        abort.abort();
        await pending;
        await vi.waitFor(() => expect(bridge.pendingPermissionCount).toBe(0));
        permissionsPerCall = 1;
        const next = bridge.callMcpAppTool(
          session.sessionId,
          input,
          new AbortController().signal,
          { clientId: session.clientId! },
        );
        if (totalCap > 1) {
          await vi.waitFor(() => expect(bridge.pendingPermissionCount).toBe(1));
          const request = bridge.getSessionSummary(session.sessionId)
            .pendingInteractions![0];
          expect(
            bridge.respondToPermission(
              request.requestId,
              { outcome: { outcome: 'selected', optionId: 'allow' } },
              { clientId: session.clientId! },
            ),
          ).toBe(true);
          await expect(next).resolves.toMatchObject({ isError: false });
        } else {
          await expect(next).resolves.toMatchObject({ isError: true });
        }
        expect(bridge.pendingPermissionCount).toBe(0);
      } finally {
        abort.abort();
        await pending?.catch(() => undefined);
        await bridge.shutdown();
      }
    },
  );
});
