/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AcpHttpTransport } from '../../src/daemon/AcpHttpTransport.js';
import { AcpWsTransport } from '../../src/daemon/AcpWsTransport.js';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import type { DaemonSkillInstallRequest } from '../../src/daemon/types.js';

// 【補足】このファイルの役割: DaemonClient のスキル（Skill: エージェントに追加する手順書・
// 機能のパッケージ）変更系 API のテスト。対象は installWorkspaceSkill /
// deleteWorkspaceSkill / setWorkspaceSkillEnabled / setWorkspaceSkillsEnabled
// （src/daemon/DaemonClient.ts）。
// ACP トランスポート（HTTP / WebSocket の両方）を使っていても、これらの変更操作は
// JSON-RPC に変換（transport.fetch）せず、素の REST（restFetch）でデーモンに送ることを確認する。

// 【補足】vi.spyOn で差し替えた transport.fetch を各テスト後に元に戻す。
afterEach(() => vi.restoreAllMocks());

// 【補足】パスのプレフィックス（/prefix）付きの baseUrl で、プレフィックスが保たれることも確認する。
const baseUrl = 'https://daemon.example/prefix';
const request: DaemonSkillInstallRequest = {
  name: 'local-skill',
  scope: 'workspace',
  source: { type: 'folder', path: '/tmp/local-skill' },
};

// 【補足】指定種別の ACP トランスポートを作り、テスト用の部品を返す:
//   - restFetch: 素の REST 用 fetch のモック（こちらが呼ばれるべき）
//   - translatedFetch: transport.fetch（JSON-RPC 変換経路）のスパイ。呼ばれたら即エラーにする
//     （＝誤って ACP 経路を使ったらテストが失敗するようにする罠）
//   - client: そのトランスポートを使う DaemonClient
function setup(kind: 'acp-http' | 'acp-ws') {
  const restFetch = vi.fn<typeof fetch>();
  const transport =
    kind === 'acp-http'
      ? new AcpHttpTransport(baseUrl, 'secret', restFetch)
      : new AcpWsTransport(
          'wss://daemon.example/prefix/acp',
          'secret',
          restFetch,
        );
  const translatedFetch = vi
    .spyOn(transport, 'fetch')
    .mockRejectedValue(new Error('Skill mutation must use native REST'));
  const client = new DaemonClient({
    baseUrl: `${baseUrl}/`,
    token: 'secret',
    transport,
  });
  return { client, restFetch, translatedFetch, transport };
}

// 【補足】以下のテスト群を acp-http と acp-ws の両方で実行する。
describe.each(['acp-http', 'acp-ws'] as const)(
  'workspace Skill mutations with %s',
  (kind) => {
    // 【補足】インストールは `POST <base>/workspace/skills/install` に JSON 本文とトークン付きで送る。
    it('installs through native REST with the base prefix, JSON and token', async () => {
      const { client, restFetch, translatedFetch } = setup(kind);
      const result = {
        skillName: request.name,
        scope: request.scope,
        installedPath: '/repo/.qwen/skills/local-skill',
      };
      restFetch.mockResolvedValue(Response.json(result));

      await expect(client.installWorkspaceSkill(request)).resolves.toEqual(
        result,
      );

      expect(translatedFetch).not.toHaveBeenCalled();
      expect(restFetch).toHaveBeenCalledTimes(1);
      const [url, init] = restFetch.mock.calls[0];
      expect(url).toBe(`${baseUrl}/workspace/skills/install`);
      expect(init?.method).toBe('POST');
      expect(JSON.parse(init?.body as string)).toEqual(request);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer secret');
      expect(headers.get('content-type')).toBe('application/json');
    });

    // 【補足】削除は `DELETE <base>/workspace/skills/<名前>?scope=...`。名前の空白は %20 に
    // エンコードされ、本文は付けない。scope はワークスペース単位/グローバルの 2 通り。
    it.each(['workspace', 'global'] as const)(
      'deletes a %s Skill through native REST and encodes its name',
      async (scope) => {
        const { client, restFetch, translatedFetch } = setup(kind);
        const skillName = 'review plan';
        const result = { skillName, scope, deleted: true };
        restFetch.mockResolvedValue(Response.json(result));

        await expect(
          client.deleteWorkspaceSkill(skillName, scope),
        ).resolves.toEqual(result);

        expect(translatedFetch).not.toHaveBeenCalled();
        expect(restFetch).toHaveBeenCalledTimes(1);
        const [url, init] = restFetch.mock.calls[0];
        expect(url).toBe(
          `${baseUrl}/workspace/skills/review%20plan?scope=${scope}`,
        );
        expect(init?.method).toBe('DELETE');
        expect(init?.body).toBeUndefined();
        expect(new Headers(init?.headers).get('authorization')).toBe(
          'Bearer secret',
        );
      },
    );

    // 【補足】スキルの有効/無効切り替えを 2 種類のクライアントで確認する:
    //   - primary: DaemonClient そのもの（既定ワークスペース）→ ルートは `/workspace`
    //   - qualified: workspaceByCwd() で限定したクライアント → `/workspaces/<エンコード済み cwd>`
    describe.each([
      { shape: 'primary', route: '/workspace' },
      {
        shape: 'qualified',
        route: '/workspaces/%2Frepo%20with%20space',
      },
    ])('$shape client Skill toggles', ({ shape, route }) => {
      // 【補足】1 件切り替え。スキル名の `/` も `%2F` にエンコードされ、パスの区切りと
      // 混同されないこと、クライアント ID ヘッダーが付くことを確認する。
      it('toggles one Skill through REST with its encoded name and client ID', async () => {
        const { client, restFetch, translatedFetch } = setup(kind);
        const scoped =
          shape === 'qualified'
            ? client.workspaceByCwd('/repo with space')
            : client;
        const result = {
          skillName: 'review/strict',
          enabled: false,
          changed: true,
          activation: 'applied',
          sessionsRefreshed: 1,
          sessionsFailed: 0,
        };
        restFetch.mockResolvedValue(Response.json(result));

        await expect(
          scoped.setWorkspaceSkillEnabled('review/strict', false, {
            clientId: 'skill-client',
          }),
        ).resolves.toEqual(result);

        expect(translatedFetch).not.toHaveBeenCalled();
        expect(restFetch).toHaveBeenCalledTimes(1);
        const [url, init] = restFetch.mock.calls[0];
        expect(url).toBe(`${baseUrl}${route}/skills/review%2Fstrict/enable`);
        expect(init?.method).toBe('POST');
        expect(JSON.parse(init?.body as string)).toEqual({ enabled: false });
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer secret');
        expect(headers.get('content-type')).toBe('application/json');
        expect(headers.get('x-qwen-client-id')).toBe('skill-client');
      });

      // 【補足】一括切り替え。名前は URL ではなく本文の skillNames 配列で送る。
      it('toggles a Skill batch through REST with its body and client ID', async () => {
        const { client, restFetch, translatedFetch } = setup(kind);
        const scoped =
          shape === 'qualified'
            ? client.workspaceByCwd('/repo with space')
            : client;
        const skillNames = ['review/strict', 'deploy skill'];
        const result = {
          enabled: true,
          activation: 'applied',
          sessionsRefreshed: 1,
          sessionsFailed: 0,
          results: skillNames.map((skillName) => ({
            skillName,
            enabled: true,
            changed: true,
          })),
          errors: [],
        };
        restFetch.mockResolvedValue(Response.json(result));

        await expect(
          scoped.setWorkspaceSkillsEnabled(skillNames, true, {
            clientId: 'skill-client',
          }),
        ).resolves.toEqual(result);

        expect(translatedFetch).not.toHaveBeenCalled();
        expect(restFetch).toHaveBeenCalledTimes(1);
        const [url, init] = restFetch.mock.calls[0];
        expect(url).toBe(`${baseUrl}${route}/skills/enable`);
        expect(init?.method).toBe('POST');
        expect(JSON.parse(init?.body as string)).toEqual({
          skillNames,
          enabled: true,
        });
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer secret');
        expect(headers.get('content-type')).toBe('application/json');
        expect(headers.get('x-qwen-client-id')).toBe('skill-client');
      });
    });
  },
);

// 【補足】エラー時の挙動と、fetch を明示注入した場合の優先順位のテスト。
describe('workspace Skill mutation REST errors and fetch injection', () => {
  // 【補足】切り替えでデーモンが 409（ロック中）を返したら、状態コードと本文付きで reject し、
  // ACP 経路での再試行もしないこと。4 通りの組み合わせ（限定クライアントか / 一括か）で確認する。
  it.each([
    { qualified: false, batch: false },
    { qualified: false, batch: true },
    { qualified: true, batch: false },
    { qualified: true, batch: true },
  ])(
    'propagates a toggle error (qualified=$qualified, batch=$batch)',
    async ({ qualified, batch }) => {
      const { client, restFetch, translatedFetch } = setup('acp-http');
      const scoped = qualified ? client.workspaceByCwd('/repo') : client;
      const body = { error: 'Skill is locked', code: 'skill_locked' };
      restFetch.mockResolvedValue(Response.json(body, { status: 409 }));

      const pending = batch
        ? scoped.setWorkspaceSkillsEnabled(['review'], false)
        : scoped.setWorkspaceSkillEnabled('review', false);

      await expect(pending).rejects.toMatchObject({ status: 409, body });
      expect(restFetch).toHaveBeenCalledTimes(1);
      expect(translatedFetch).not.toHaveBeenCalled();
    },
  );

  // 【補足】インストール/削除でもエラーを成功扱いせず、'Skill: <理由>' 形式のメッセージで返す。
  it.each(['install', 'delete'] as const)(
    'propagates a daemon error from %s instead of reporting success',
    async (operation) => {
      const { client, restFetch, translatedFetch } = setup('acp-http');
      const body = { error: 'Skill is locked', code: 'skill_locked' };
      restFetch.mockResolvedValue(Response.json(body, { status: 409 }));

      const pending =
        operation === 'install'
          ? client.installWorkspaceSkill(request)
          : client.deleteWorkspaceSkill(request.name, request.scope);

      await expect(pending).rejects.toMatchObject({
        status: 409,
        body,
        message: 'Skill: Skill is locked',
      });
      expect(translatedFetch).not.toHaveBeenCalled();
    },
  );

  // 【補足】DaemonClient に fetch を明示注入した場合は、トランスポートの restFetch より優先される。
  it('honors an explicitly injected native fetch for both mutations', async () => {
    const { transport, restFetch, translatedFetch } = setup('acp-ws');
    const result = { skillName: request.name, scope: request.scope };
    const injectedFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json(result));
    const client = new DaemonClient({
      baseUrl,
      transport,
      fetch: injectedFetch,
    });

    await client.installWorkspaceSkill(request);
    await client.deleteWorkspaceSkill(request.name, request.scope);

    expect(injectedFetch).toHaveBeenCalledTimes(2);
    expect(restFetch).not.toHaveBeenCalled();
    expect(translatedFetch).not.toHaveBeenCalled();
  });
});
