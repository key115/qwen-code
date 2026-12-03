/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import { AcpDispatcher } from './dispatch.js';

// 【補足】このファイルの役割: SSH ワークスペース（リモートホスト上のディレクトリを作業場所にする
// ワークスペース）で、ACP-over-HTTP のディスパッチャー（dispatch.ts の AcpDispatcher）が
// 「許可されたメソッドだけを受け付け・広告する」ことを検証するテスト。
// dispatch.ts では SSH_METHODS（許可リスト）にないメソッドを handleInRuntime() 冒頭で
// errorKind 'ssh_workspace_operation_unsupported'（httpStatus 501）として拒否し、
// buildInitializeResult() の広告メソッド一覧からも外している。
// これが崩れると、SSH ワークスペースなのにローカルマシン上でシェル実行・ファイル作成が
// 行われる（＝別ホストを操作してしまう）危険があるため、ゲートを厳密に固定している。
//
// 【補足】テスト全体で共通の作り方:
//   - `type Deps = ConstructorParameters<typeof AcpDispatcher>` は TypeScript のユーティリティ型で、
//     コンストラクター引数の型をタプル（配列型）として取り出す。Deps[0] は 1 番目の引数（bridge）の型。
//     Java ならリフレクションで引数型を調べるところを、コンパイル時の型操作で済ませている。
//   - 引数 0〜5 は bridge / boundWorkspace / getEnv / workspace / workspaceRememberLane /
//     requestedSessionIdAdmission、引数 6 が fsFactory（WorkspaceFileSystemFactory）。
//     fsFactory.sshWorkspace に値を入れることで「SSH ワークスペース」として振る舞わせる。
//   - 使わない依存は `{} as Deps[n]` で空オブジェクトを型だけ合わせて渡す（モックの手抜きではなく、
//     ゲートで弾かれるならそこまで到達しないことを確かめる意図もある）。
//   - sendConn は「接続へ JSON-RPC フレームを送る関数」のモック。応答内容を検査するために使う。
describe('SSH ACP HTTP dispatch', () => {
  // 【補足】シェル実行機能（sessionShellCommandEnabled、コンストラクター第 9 引数）の on/off 両方で、
  // initialize 応答の `_meta.qwen.methods`（クライアントに広告する拡張メソッド一覧）が
  // SSH ゲートを通るものだけになっているかを確認する。
  // 手順:
  //   1. buildInitializeResult() で広告メソッド一覧を取得
  //   2. SSH でも使える代表的メソッドが含まれ、`_qwen/session/shell` が含まれないことを確認
  //   3. 広告された全メソッドを実際に handle() に流し、1 つも
  //      'ssh_workspace_operation_unsupported' で拒否されないことを確認
  //      （＝「広告したのに呼ぶと拒否される」という食い違いが無い）
  // `it.each([false, true])` は同じテストを引数違いで 2 回実行する（JUnit の @ParameterizedTest に相当）。
  // テスト名の `%s` には引数値が埋め込まれる。
  it.each([false, true])(
    'advertises only methods admitted by the SSH gate (shell=%s)',
    async (shellEnabled) => {
      type Deps = ConstructorParameters<typeof AcpDispatcher>;
      const dispatcher = new AcpDispatcher(
        {} as Deps[0],
        '/local/anchor',
        () => ({}),
        {} as Deps[3],
        {} as Deps[4],
        {} as Deps[5],
        {
          sshWorkspace: { host: 'host', directory: '/srv/project' },
        } as Deps[6],
        undefined,
        shellEnabled,
      );
      const capabilities = dispatcher.buildInitializeResult('client')[
        'agentCapabilities'
      ] as {
        _meta: { qwen: { methods: string[] } };
      };
      const methods = capabilities._meta.qwen.methods;
      expect(methods).toEqual(
        expect.arrayContaining([
          '_qwen/file/read',
          '_qwen/file/glob',
          '_qwen/workspace/voice',
          // The grant is the only in-app trust recovery an SSH-backed
          // workspace has. The sweep below cannot pin its admission because
          // it iterates this already-filtered list, so assert membership.
          //
          // 日本語
          // 信頼付与（trust grant）は、SSH ワークスペースがアプリ内で信頼状態を回復できる唯一の手段。
          // 下のループ（全メソッドを流す検査）は既にフィルター済みの一覧を回すだけなので、
          // このメソッドが許可リストから漏れても検出できない。そのため、ここで含まれていることを明示的に確認する。
          '_qwen/workspace/trust/grant',
        ]),
      );
      expect(methods).not.toContain('_qwen/session/shell');
      const sendConn = vi.fn();
      // 【補足】依存がほぼ空オブジェクトなので、ゲートを通過した後の本処理は例外で失敗することが多い。
      // ここで知りたいのは「ゲートで拒否されたか」だけなので、Promise.allSettled で成功・失敗を
      // 問わず完了を待ち、例外でテストが止まらないようにしている。
      for (const method of methods) {
        await Promise.allSettled([
          dispatcher.handle(
            { sendConn, clientId: 'client' } as unknown as Parameters<
              AcpDispatcher['handle']
            >[0],
            { jsonrpc: '2.0', id: 1, method, params: {} },
          ),
        ]);
      }
      // 【補足】sendConn.mock.calls は「各呼び出しの引数配列」の配列。`([frame]) =>` は分割代入で
      // 第 1 引数（送られた JSON-RPC フレーム）を取り出している。`?.` はオプショナルチェーンで、
      // error や data が無ければ undefined になる（Java の NullPointerException を避ける書き方）。
      expect(
        sendConn.mock.calls.some(
          ([frame]) =>
            frame.error?.data?.errorKind ===
            'ssh_workspace_operation_unsupported',
        ),
      ).toBe(false);
    },
  );

  // 【補足】SSH 経由の glob（ファイル名パターン検索）で、結果件数が上限（maxResults: 10）未満でも
  // リモート側が「結果は不完全（truncated）」と報告した場合に、その truncated: true を
  // 応答へそのまま引き継ぐことを確認する。
  // 件数だけで「上限に届いていないから完全」と判断してしまうと、リモート側の打ち切り
  // （タイムアウト等）が隠れ、クライアントが不完全な結果を完全だと誤解してしまうため。
  it('preserves incomplete glob results below the result cap', async () => {
    type Deps = ConstructorParameters<typeof AcpDispatcher>;
    // 【補足】Object.assign で配列に truncated プロパティを追加している。JS の配列はオブジェクトなので
    // 任意のプロパティを生やせる（Java の List には不可能な書き方）。リモート glob 実装が
    // 「配列 + truncated フラグ」の形で結果を返すことを模している。
    const matches = Object.assign(['/local/anchor/visible.txt'], {
      truncated: true,
    });
    const dispatcher = new AcpDispatcher(
      {} as Deps[0],
      '/local/anchor',
      () => ({}),
      {} as Deps[3],
      {} as Deps[4],
      {} as Deps[5],
      {
        sshWorkspace: { host: 'host', directory: '/srv/project' },
        // 【補足】forRequest() はリクエストごとのファイルシステム実装を返すファクトリー。
        // ここでは glob だけを持つスタブを返し、上で作った matches を結果として返させる。
        forRequest: () => ({ glob: async () => matches }),
      } as unknown as Deps[6],
    );
    const sendConn = vi.fn().mockResolvedValue('delivered');
    await dispatcher.handle(
      { sendConn } as unknown as Parameters<AcpDispatcher['handle']>[0],
      {
        jsonrpc: '2.0',
        id: 1,
        method: '_qwen/file/glob',
        params: { pattern: '*.txt', maxResults: 10 },
      },
    );
    expect(sendConn).toHaveBeenCalledWith(
      expect.objectContaining({
        result: {
          pattern: '*.txt',
          matches: ['/local/anchor/visible.txt'],
          truncated: true,
        },
      }),
      undefined,
    );
    expect(sendConn).toHaveBeenCalledOnce();
  });
  // 【補足】SSH ワークスペースでは使えないメソッド（シェル実行・ワークスペース初期化・MCP サーバー追加・
  // セッション分岐・成果物追加）が、ローカルのサービス（bridge 等）に入る前に 501 相当で
  // 拒否されることを確認する。
  // params に `command: 'touch wrong-host'` を入れているのは、もしゲートをすり抜けると
  // SSH 先ではなくデーモンが動くローカルホストでコマンドが実行されてしまう、という事故を想定した値。
  // executeShellCommand のモックが一度も呼ばれないことで「ローカル実行に到達していない」ことを保証する。
  it.each([
    '_qwen/session/shell',
    '_qwen/workspace/init',
    '_qwen/workspace/mcp/servers/add',
    'session/fork',
    '_qwen/session/artifacts/add',
  ])('rejects %s before entering local services', async (method) => {
    type Deps = ConstructorParameters<typeof AcpDispatcher>;
    const executeShellCommand = vi.fn();
    const dispatcher = new AcpDispatcher(
      { executeShellCommand } as unknown as Deps[0],
      '/local/anchor',
      () => ({}),
      {} as Deps[3],
      {} as Deps[4],
      {} as Deps[5],
      { sshWorkspace: { host: 'host', directory: '/srv/project' } } as Deps[6],
    );
    const sendConn = vi.fn();
    await dispatcher.handle(
      { sendConn } as unknown as Parameters<AcpDispatcher['handle']>[0],
      {
        jsonrpc: '2.0',
        id: 1,
        method,
        params: { command: 'touch wrong-host', sessionId: 'session' },
      },
    );
    expect(sendConn).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          data: {
            errorKind: 'ssh_workspace_operation_unsupported',
            httpStatus: 501,
          },
        }),
      }),
    );
    expect(executeShellCommand).not.toHaveBeenCalled();
  });
  // 【補足】SSH ワークスペースでも許可されている参照系メソッド（プロバイダー状態・ツール状態・
  // 音声機能状態）が、選択中のワークスペースサービス（コンストラクター第 4 引数 workspace）へ
  // 正しく委譲され、その戻り値が JSON-RPC の result として返ることを確認する。
  //   - tools だけは引数無しで呼ばれる（【推測】要求元クライアントに依存しない情報のため）。
  //   - それ以外は workspaceCwd（バインドされたワークスペース）と originatorClientId（要求元クライアント）
  //     を含むオプションで呼ばれる。
  // `as const` はタプルの要素をリテラル型として固定する TypeScript 構文で、
  // method/action の型が string ではなく具体的な文字列リテラルの組になる。
  it.each([
    ['_qwen/workspace/providers', 'getWorkspaceProvidersStatus'],
    ['_qwen/workspace/tools', 'getWorkspaceToolsStatus'],
    ['_qwen/workspace/voice', 'getWorkspaceVoiceStatus'],
  ] as const)(
    'allows %s on the selected workspace service',
    async (method, action) => {
      type Deps = ConstructorParameters<typeof AcpDispatcher>;
      const service = vi.fn().mockResolvedValue({ selected: '/local/anchor' });
      const dispatcher = new AcpDispatcher(
        { [action]: service } as unknown as Deps[0],
        '/local/anchor',
        () => ({}),
        { [action]: service } as unknown as Deps[3],
        {} as Deps[4],
        {} as Deps[5],
        {
          sshWorkspace: { host: 'host', directory: '/srv/project' },
        } as Deps[6],
      );
      const sendConn = vi.fn().mockResolvedValue('delivered');
      await dispatcher.handle(
        { sendConn, clientId: 'client' } as unknown as Parameters<
          AcpDispatcher['handle']
        >[0],
        { jsonrpc: '2.0', id: 1, method },
      );
      if (method === '_qwen/workspace/tools')
        expect(service).toHaveBeenCalledWith();
      else
        expect(service).toHaveBeenCalledWith(
          expect.objectContaining({
            workspaceCwd: '/local/anchor',
            originatorClientId: 'client',
          }),
        );
      expect(sendConn).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 1,
          result: { selected: '/local/anchor' },
        }),
        undefined,
      );
      expect(sendConn).toHaveBeenCalledOnce();
    },
  );
});
