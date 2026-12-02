/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークフロー祖先ディレクトリ信頼確認（ACP 拡張メソッド
// WORKFLOW_ANCESTOR_TRUST_METHOD = 'qwen/control/workflow/ancestor-trust'）の親側（ブリッジ）処理、
// bridgeClient.ts の BridgeClient.handleWorkflowAncestorTrust() を検証するセキュリティ寄りのテスト。
// 子プロセスが「作業ディレクトリの祖先にあるワークフロー定義を信頼してよいか」を問い合わせると、ブリッジは
// セッション状態を確認したうえでホスト側ハンドラー（BridgeOptions.onWorkflowAncestorTrust。本番の判定は
// packages/cli/src/serve/workflow-ancestor-trust.ts）に委ね、結果を返す。
// 設計は fail-closed（迷ったら拒否）で、次のどれか 1 つでも怪しければ全要素 false を返す:
//   - セッションの所有権が無い / エントリが無い・差し替わった / 終了中 / ワークスペース変更フェンス中
//   - realpath した実効 cwd が要求の canonicalTargetDir と一致しない（ホスト問い合わせの前後 2 回確認）
//   - ホストの判定が不正な形・isCurrent() が true を返さない・例外
// 前半は BridgeClient を直接生成する単体テスト、後半は makeBridge() を使った結合テスト。
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RequestError } from '@agentclientprotocol/sdk';
import { BridgeClient, type BridgeClientSessionEntry } from './bridgeClient.js';
import { makeBridge, makeChannel } from './internal/testUtils.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import {
  WORKFLOW_ANCESTOR_TRUST_METHOD,
  type WorkflowAncestorTrustDecision,
  type WorkflowAncestorTrustHandler,
} from './workflow-ancestor-trust.js';

// 【補足】ホスト側ハンドラーの判定結果を作るヘルパー。isCurrent は常に true（判定後も状態が有効）とする。
function decision(trusted: readonly boolean[]): WorkflowAncestorTrustDecision {
  return { trusted, isCurrent: () => true };
}

describe('workflow ancestor trust bridge dispatch', () => {
  let directory: string;
  let entry: BridgeClientSessionEntry | undefined;
  let owned: boolean;

  // 【補足】各テストで実在する一時ディレクトリを作り、そこを cwd とするセッションエントリを用意する。
  // 実装が fs.realpath で実パスを比較するため、mkdtemp の結果も realpath で正規化しておく
  // （macOS の /var → /private/var のようなシンボリックリンク差異を避ける）。owned はセッション所有権の有無。
  beforeEach(async () => {
    directory = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-workflow-trust-')),
    );
    entry = {
      sessionId: 'session',
      workspaceCwd: directory,
      effectiveCwd: directory,
      closing: false,
    } as BridgeClientSessionEntry;
    owned = true;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  // 【補足】正当な問い合わせリクエスト（v=1、対象は directory、祖先は親ディレクトリ 1 つ）を作る。
  function request() {
    return {
      v: 1,
      sessionId: 'session',
      canonicalTargetDir: directory,
      ancestorDirs: [path.dirname(directory)],
    };
  }

  // 【補足】BridgeClient を直接生成する。コンストラクタは位置引数が多いため、必要な先頭 5 個だけ配列に入れ、
  // 9 番目（ownsSession: セッション所有判定）と 26 番目（onWorkflowAncestorTrust: ホスト側ハンドラー）を
  // 添字で差し込んでいる。`ConstructorParameters<typeof BridgeClient>` はコンストラクタ引数のタプル型。
  // 権限要求（mediator.request）は呼ばれてはならないので、呼ばれたら例外を投げるようにしている。
  function makeClient(handler?: WorkflowAncestorTrustHandler) {
    const resolveEntry = vi.fn((id?: string) =>
      id === 'session' ? entry : undefined,
    );
    const args: ConstructorParameters<typeof BridgeClient> = [
      resolveEntry,
      () => undefined,
      {
        request: async () => {
          throw new Error('Unexpected permission request');
        },
        cancelForPrompt: () => undefined,
        cancelWorkflowApproval: () => undefined,
        policy: 'first-responder',
      },
      0,
      Infinity,
    ];
    args[9] = () => owned;
    args[26] = handler;
    return { client: new BridgeClient(...args), resolveEntry };
  }

  // 【補足】ホスト側ハンドラーが未設定なら、メソッド自体が存在しない扱い（JSON-RPC の Method not found: -32601）になること。
  it('keeps the method unavailable without a host hook', async () => {
    const { client } = makeClient();
    await expect(
      client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, request()),
    ).rejects.toMatchObject({ code: -32601 });
  });

  // 【補足】形式不正（sessionId 欠落、v≠1、疎な配列 `new Array(1)` の祖先リスト）は Invalid params（-32602）で拒否し、
  // セッション解決（resolveEntry）もハンドラー呼び出しも行わないこと（不正入力で内部状態に触れない）。
  it('rejects shape errors before resolving any session', async () => {
    const handler = vi.fn(async () => decision([true]));
    const { client, resolveEntry } = makeClient(handler);
    for (const invalid of [
      { ...request(), sessionId: undefined },
      { ...request(), v: 0 },
      { ...request(), ancestorDirs: new Array(1) },
    ]) {
      await expect(
        client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, invalid),
      ).rejects.toMatchObject({ code: -32602 });
    }
    expect(resolveEntry).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】ハンドラーに渡す workspaceCwd / effectiveCwd は、子プロセスが送ってきた値（'/untrusted-client-workspace'）
  // ではなく親（ブリッジ）が保持するセッションエントリの値であること、複数祖先の判定結果 [true, false] が
  // 順序どおりそのまま返ることを確認する。子プロセスの自己申告を信用しないための検証。
  it('passes parent-owned cwd values and preserves the whole decision batch', async () => {
    const handler = vi.fn(async () => decision([true, false]));
    const { client } = makeClient(handler);
    const params = {
      ...request(),
      ancestorDirs: [path.dirname(directory), path.parse(directory).root],
      workspaceCwd: '/untrusted-client-workspace',
    };
    await expect(
      client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, params),
    ).resolves.toEqual({ v: 1, trusted: [true, false] });
    expect(handler).toHaveBeenCalledWith({
      sessionId: 'session',
      workspaceCwd: directory,
      effectiveCwd: directory,
      canonicalTargetDir: directory,
      ancestorDirs: params.ancestorDirs,
    });
  });

  // 【補足】セッション状態が利用不可のときは、ホストに問い合わせずに拒否（[false]）すること:
  // foreign=他チャネル所有、missing=エントリ無し、closing=終了中、fenced=ワークスペース変更フェンス中、
  // cwd-mismatch=要求の対象ディレクトリが実際の cwd と違う。foreign ではエントリ解決すら行わない。
  it.each(['foreign', 'missing', 'closing', 'fenced', 'cwd-mismatch'])(
    'denies an unavailable %s context without calling the host',
    async (state) => {
      const handler = vi.fn(async () => decision([true]));
      const { client, resolveEntry } = makeClient(handler);
      const params = request();
      if (state === 'foreign') owned = false;
      if (state === 'missing') entry = undefined;
      if (state === 'closing') entry!.closing = true;
      if (state === 'fenced') entry!.workspaceChangeFence = 1;
      if (state === 'cwd-mismatch')
        params.canonicalTargetDir = path.dirname(directory);
      await expect(
        client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, params),
      ).resolves.toEqual({ v: 1, trusted: [false] });
      if (state === 'foreign') expect(resolveEntry).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
    },
  );

  // 【補足】祖先が 0 件なら、セッション解決もハンドラー呼び出しもせず空配列を返すこと（早期リターン）。
  it('returns an empty batch without a session lookup', async () => {
    const handler = vi.fn(async () => decision([true]));
    const { client, resolveEntry } = makeClient(handler);
    await expect(
      client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, {
        ...request(),
        ancestorDirs: [],
      }),
    ).resolves.toEqual({ v: 1, trusted: [] });
    expect(resolveEntry).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】ホストの判定待ち（await）の間に状態が変わった場合、遅れて届いた許可（late grant）を捨てること。
  // ハンドラーの中で所有権・エントリの差し替え・effectiveCwd・workspaceCwd・終了中・フェンス・
  // cwdChangeEpoch（cd 処理の世代番号）のいずれかを変えてから true を返しても、結果は [false] になる。
  // await を挟むと前提が崩れうる TOCTOU（確認時と使用時の不一致）への対策を確かめている。
  it.each([
    'ownership',
    'replacement',
    'effective-cwd',
    'workspace-cwd',
    'closing',
    'fence',
    'cwd-epoch',
  ])('discards a late grant after %s changes', async (change) => {
    const handler = vi.fn(async () => {
      if (change === 'ownership') owned = false;
      if (change === 'replacement') entry = { ...entry! };
      if (change === 'effective-cwd')
        entry!.effectiveCwd = path.dirname(directory);
      if (change === 'workspace-cwd')
        entry!.workspaceCwd = path.dirname(directory);
      if (change === 'closing') entry!.closing = true;
      if (change === 'fence') entry!.workspaceChangeFence = 1;
      if (change === 'cwd-epoch') entry!.cwdChangeEpoch = 2;
      return decision([true]);
    });
    const { client } = makeClient(handler);
    await expect(
      client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, request()),
    ).resolves.toEqual({ v: 1, trusted: [false] });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  // 【補足】effectiveCwd がシンボリックリンク（Windows ではジャンクション 'junction'）の場合に、
  // ホストの判定中にリンク先を target から alternate に差し替えると、判定後の 2 回目の realpath 確認で
  // 不一致を検出して拒否すること。リンク差し替えによる信頼範囲のすり替え攻撃への対策。
  it('rechecks the effective cwd canonical path after a host decision', async () => {
    const alternate = path.join(directory, 'alternate');
    const target = path.join(directory, 'target');
    const alias = path.join(directory, 'alias');
    await fs.mkdir(alternate);
    await fs.mkdir(target);
    await fs.symlink(target, alias, 'junction');
    entry!.effectiveCwd = alias;
    const handler = vi.fn(async () => {
      await fs.unlink(alias);
      await fs.symlink(alternate, alias, 'junction');
      return decision([true]);
    });
    const { client } = makeClient(handler);
    await expect(
      client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, {
        ...request(),
        canonicalTargetDir: target,
      }),
    ).resolves.toEqual({ v: 1, trusted: [false] });
  });

  // 【補足】最後の realpath 確認（2 回目）の実行中にホスト側で許可が取り消された（isCurrent() が false になった）場合、
  // その許可を捨てること。vi.spyOn(fs, 'realpath') で 1 回目は即座に、2 回目は finalProbe が解決されるまで
  // 待たせ、その隙に published=false にしてから完了させる。decision.isCurrent() が最後に確認されることの検証。
  it('discards an ancestor grant revoked during the final canonical path probe', async () => {
    let published = true;
    let finishProbe!: (value: string) => void;
    const finalProbe = new Promise<string>((resolve) => {
      finishProbe = resolve;
    });
    const handler = vi.fn(async () => ({
      trusted: [published],
      isCurrent: () => published,
    }));
    const { client } = makeClient(handler);
    const realpath = vi
      .spyOn(fs, 'realpath')
      .mockImplementationOnce(async () => directory)
      .mockImplementationOnce(() => finalProbe);
    const result = client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, request());
    await vi.waitFor(() => expect(realpath).toHaveBeenCalledTimes(2));
    published = false;
    finishProbe(directory);
    await expect(result).resolves.toEqual({ v: 1, trusted: [false] });
  });

  // 【補足】ホストの鮮度確認関数 isCurrent が不正なら拒否すること: missing=関数が無い、false=false を返す、
  // throwing=例外を投げる、async=Promise を返す（`!== true` 判定なので Promise は真偽値 true と見なされない）。
  it.each(['missing', 'false', 'throwing', 'async'])(
    'denies a %s host freshness check',
    async (state) => {
      const handler = async () => ({
        trusted: [true],
        isCurrent:
          state === 'missing'
            ? undefined
            : state === 'async'
              ? async () => true
              : () => {
                  if (state === 'throwing') throw new Error('private policy');
                  return false;
                },
      });
      const { client } = makeClient(handler as WorkflowAncestorTrustHandler);
      await expect(
        client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, request()),
      ).resolves.toEqual({ v: 1, trusted: [false] });
    },
  );

  // 【補足】ホストの trusted 配列が不正（要素数が祖先数と不一致、boolean 以外の要素、疎な配列）なら拒否すること。
  // `%#` はテスト名にケースの添字を埋め込む it.each の書式。
  it.each([[], [true, true], [1], ['true'], new Array(1)])(
    'denies a malformed host result %#',
    async (trusted) => {
      const { client } = makeClient((async () =>
        decision(trusted as boolean[])) as WorkflowAncestorTrustHandler);
      await expect(
        client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, request()),
      ).resolves.toEqual({ v: 1, trusted: [false] });
    },
  );

  // 【補足】ハンドラーが例外を投げた場合も、cwd が存在しない（realpath 失敗）場合も、エラー詳細を子プロセスへ漏らさず
  // 単に [false] を返すこと（例外メッセージにポリシー内容などの機密が含まれうるため）。後者ではハンドラーを呼ばない。
  it('denies an unavailable directory or throwing hook without leaking details', async () => {
    const handler = vi.fn(async () => {
      throw new Error('private capability or policy content');
    });
    const { client } = makeClient(handler);
    await expect(
      client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, request()),
    ).resolves.toEqual({ v: 1, trusted: [false] });
    entry!.effectiveCwd = path.join(directory, 'missing');
    handler.mockClear();
    await expect(
      client.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, request()),
    ).resolves.toEqual({ v: 1, trusted: [false] });
    expect(handler).not.toHaveBeenCalled();
  });

  // 【補足】本番と同じ makeBridge()（createAcpSessionBridge）経由でも onWorkflowAncestorTrust が BridgeClient まで
  // 配線されていることと、別ブリッジ（別チャネル）の子プロセスが他人のセッション ID で問い合わせても
  // 所有権チェックで拒否され、ハンドラーが呼ばれないことを確認する。
  it('forwards the hook through the production bridge factory and fences foreign channels', async () => {
    const first = makeChannel();
    const second = makeChannel({ sessionIdPrefix: 'second' });
    const handler = vi.fn(async () => decision([true]));
    const firstBridge = makeBridge({
      boundWorkspace: directory,
      channelFactory: async () => first.channel,
      onWorkflowAncestorTrust: handler,
    });
    const secondBridge = makeBridge({
      boundWorkspace: directory,
      channelFactory: async () => second.channel,
      onWorkflowAncestorTrust: handler,
    });
    try {
      const session = await firstBridge.spawnOrAttach({
        workspaceCwd: directory,
      });
      await secondBridge.spawnOrAttach({
        workspaceCwd: directory,
      });
      await expect(
        first.agentConnection.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, {
          ...request(),
          sessionId: session.sessionId,
        }),
      ).resolves.toMatchObject({ trusted: [true] });
      expect(handler).toHaveBeenCalledWith({
        sessionId: session.sessionId,
        workspaceCwd: directory,
        effectiveCwd: directory,
        canonicalTargetDir: directory,
        ancestorDirs: [path.dirname(directory)],
      });
      handler.mockClear();
      await expect(
        second.agentConnection.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, {
          ...request(),
          sessionId: session.sessionId,
        }),
      ).resolves.toMatchObject({ trusted: [false] });
      expect(handler).not.toHaveBeenCalled();
    } finally {
      await firstBridge.shutdown();
      await secondBridge.shutdown();
    }
  });

  // 【補足】cd（作業ディレクトリ変更: changeSessionCwd）の実行中は、保留中の許可を無効化し新規の問い合わせも
  // ハンドラーを呼ばずに拒否すること、cd が成功・失敗・キャンセルのいずれで終わっても、その後は信頼確認が
  // 正常に復帰することを検証する。手順:
  //   1. 信頼問い合わせを開始し、ハンドラー内で trustBlocked により停止させる（trustEntered で到達を確認）。
  //   2. cd を開始し、子プロセス側の sessionCd 拡張メソッドを cdBlocked で停止させる（cd 実行中の状態を作る）。
  //   3. ハンドラーを解放 → cd 中に状態が変わったため保留中の問い合わせは [false]。cd 中の新規問い合わせも [false]。
  //   4. cd を解放し結果（成功 / -32603 失敗 / -32800 キャンセル）を確認した後、新しい cwd（成功時）または
  //      元の cwd（失敗・キャンセル時）での問い合わせが [true] に戻ることを確認する。
  // 【推測】cd 中は cwdChangeEpoch が奇数になり、isCurrent() の `% 2 === 0` 判定で拒否される仕組み。
  it.each(['success', 'failure', 'cancelled'])(
    'invalidates pending grants during cd and recovers after %s',
    async (outcome) => {
      const nextCwd = path.join(directory, 'nested');
      await fs.mkdir(nextCwd);
      let releaseTrust!: () => void;
      const trustBlocked = new Promise<void>((resolve) => {
        releaseTrust = resolve;
      });
      let enteredTrust!: () => void;
      const trustEntered = new Promise<void>((resolve) => {
        enteredTrust = resolve;
      });
      let releaseCd!: () => void;
      const cdBlocked = new Promise<void>((resolve) => {
        releaseCd = resolve;
      });
      let enteredCd!: () => void;
      const cdEntered = new Promise<void>((resolve) => {
        enteredCd = resolve;
      });
      const handle = makeChannel({
        extMethodImpl: async (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionCd) {
            enteredCd();
            await cdBlocked;
            if (outcome !== 'success') {
              throw new RequestError(
                outcome === 'cancelled' ? -32800 : -32603,
                outcome === 'cancelled' ? 'cd cancelled' : 'cd failed',
              );
            }
            return { previousCwd: directory, newCwd: nextCwd, warnings: [] };
          }
          return {};
        },
      });
      const handler = vi.fn(async () => {
        enteredTrust();
        await trustBlocked;
        return decision([true]);
      });
      const bridge = makeBridge({
        boundWorkspace: directory,
        channelFactory: async () => handle.channel,
        onWorkflowAncestorTrust: handler,
      });
      try {
        const session = await bridge.spawnOrAttach({ workspaceCwd: directory });
        const query = (cwd = directory) =>
          handle.agentConnection.extMethod(WORKFLOW_ANCESTOR_TRUST_METHOD, {
            ...request(),
            sessionId: session.sessionId,
            canonicalTargetDir: cwd,
          });
        const pending = query();
        await trustEntered;
        const cd = bridge.changeSessionCwd(session.sessionId, {
          path: nextCwd,
        });
        // 【補足】cd が reject してもテストの後半で待てるよう、成功・失敗どちらでも解決する Promise を作っておく
        // （未処理の reject を防ぐ目的も兼ねる）。
        const settledCd = cd.then(
          () => undefined,
          () => undefined,
        );
        await cdEntered;
        releaseTrust();
        await expect(pending).resolves.toMatchObject({ trusted: [false] });
        handler.mockClear();
        await expect(query()).resolves.toMatchObject({ trusted: [false] });
        expect(handler).not.toHaveBeenCalled();
        releaseCd();
        if (outcome === 'success')
          await expect(cd).resolves.toMatchObject({ newCwd: nextCwd });
        else
          await expect(cd).rejects.toMatchObject({
            code: outcome === 'cancelled' ? -32800 : -32603,
          });
        await settledCd;
        await expect(
          query(outcome === 'success' ? nextCwd : directory),
        ).resolves.toMatchObject({ trusted: [true] });
      } finally {
        releaseTrust();
        releaseCd();
        await bridge.shutdown();
      }
    },
  );
});
