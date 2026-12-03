/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonSkillInstallError } from '../../src/daemon/DaemonSkillInstallError.js';

// 【補足】このファイルの役割: スキルのアーカイブ（zip）インストール API のテスト。
// 対象は DaemonClient の installWorkspaceConfigSkillArchive（zip のバイト列を直接アップロード）、
// installWorkspaceConfigSkill（デーモン側にある zip のパスを指定）、
// getWorkspaceSkillInstallAttempt（インストール試行の結果＝受領証 receipt を照会）。
// 重要な設計: 各インストールには試行 ID（attemptId, UUID）が付く。通信が途中で切れても
// 自動で再送はせず（二重インストール防止）、利用者は attemptId で結果を後から照会できる。

// 【補足】テスト共通の試行 ID と、デーモンが返すインストール成功結果のひな形。
const id = '87ff2204-4713-49bf-929e-cc46e83ab710';
const result = {
  skillName: 'example',
  scope: 'global',
  attemptId: id,
  archiveSha256: 'a'.repeat(64),
  activation: 'deferred',
};
// 【補足】偽タイマーと、vi.stubGlobal で差し替えたグローバル（XMLHttpRequest）を毎回元に戻す。
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('native Skill archive client', () => {
  // 【補足】Blob（バイナリデータ）を JSON に包まず本文としてそのまま送ること（content-type は
  // application/octet-stream）。送り先は、通常クライアントなら `/workspace`、workspaceByCwd() で
  // 限定したクライアントならそのワークスペースのルート。名前と attemptId はクエリ文字列で渡す。
  it.each([false, true])(
    'sends a Blob directly to the selected owner (workspace=%s)',
    async (workspace) => {
      const data = new Blob(['zip bytes']);
      const fetch = vi.fn(async () =>
        Response.json({ ...result, scope: workspace ? 'workspace' : 'global' }),
      );
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        token: 'secret',
        fetch,
      });
      const selected = workspace ? client.workspaceByCwd('/secondary') : client;
      await selected.installWorkspaceConfigSkillArchive({
        name: 'example',
        data,
        attemptId: id,
      });
      const [url, options] = fetch.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(url).toBe(
        `http://daemon${workspace ? '/workspaces/%2Fsecondary' : '/workspace'}/config/skills/install-archive?name=example&attemptId=${id}`,
      );
      expect(options.body).toBe(data);
      expect(new Headers(options.headers).get('authorization')).toBe(
        'Bearer secret',
      );
      expect(new Headers(options.headers).get('content-type')).toBe(
        'application/octet-stream',
      );
    },
  );

  // 【補足】attemptId を指定しなかった場合は送信前に UUID を生成して URL に載せる。
  // 接続断（TypeError）で失敗したら、元の原因（cause）と attemptId を持つ DaemonSkillInstallError を
  // 投げ、再送はしない（fetch は 1 回だけ）。利用者はこの attemptId で結果を照会できる。
  it('generates an attempt before a response exists, preserves its cause, and never retransmits', async () => {
    const cause = new TypeError('connection lost');
    const fetch = vi.fn(async (_input: RequestInfo | URL) => {
      throw cause;
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const error = await client
      .installWorkspaceConfigSkillArchive({
        name: 'example',
        data: new Uint8Array([1]),
      })
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(DaemonSkillInstallError);
    if (!(error instanceof DaemonSkillInstallError)) throw error;
    expect(error.attemptId).toMatch(/^[a-f0-9]{8}-[a-f0-9-]{27}$/);
    expect(error.cause).toBe(cause);
    expect(String(fetch.mock.calls[0]?.[0])).toContain(error.attemptId);
    expect(fetch).toHaveBeenCalledOnce();
  });

  // 【補足】デーモン側にある zip ファイルを指定する形式は JSON の config エンドポイントへ送る。
  // HTTP 400（ダイジェスト不一致）の場合、エラーに attemptId・状態コード・本文が保持されること。
  it('sends zip-file only through config and retains HTTP failure details', async () => {
    const body = {
      code: 'skill_archive_digest_mismatch',
      error: 'digest mismatch',
    };
    const fetch = vi.fn(async () => Response.json(body, { status: 400 }));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const error = await client
      .installWorkspaceConfigSkill({
        name: 'example',
        scope: 'global',
        attemptId: id,
        source: { type: 'zip-file', path: '/daemon/archive.zip' },
      })
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ attemptId: id, status: 400, body });
    const [url, options] = fetch.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe('http://daemon/workspace/config/skills/install');
    expect(JSON.parse(String(options.body))).toMatchObject({
      attemptId: id,
      source: { type: 'zip-file', path: '/daemon/archive.zip' },
    });
  });

  // 【補足】大きなアーカイブのアップロードには時間がかかるため、クライアント全体の既定
  // タイムアウト（ここでは 5ms）より長い専用の既定値 130 秒が使われること。
  // 偽タイマーで 129.999 秒では未完了、130 秒ちょうどで TimeoutError になることを確認する。
  it('uses a 130 second default even when the client default is shorter', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(
      (_input: RequestInfo | URL, options?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          options?.signal?.addEventListener(
            'abort',
            () => reject(options.signal?.reason),
            { once: true },
          ),
        ),
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
      fetchTimeoutMs: 5,
    });
    let settled = false;
    const operation = client
      .installWorkspaceConfigSkillArchive({
        name: 'example',
        data: new Uint8Array([1]),
        attemptId: id,
      })
      .catch((error: unknown) => {
        settled = true;
        return error;
      });
    await vi.advanceTimersByTimeAsync(129_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await operation).toMatchObject({
      attemptId: id,
      cause: { name: 'TimeoutError' },
    });
  });

  // 【補足】timeoutMs: 0（タイムアウト無効）でも、呼び出し元の AbortSignal による中断は効くこと。
  // さらに、中断後の結果照会（getWorkspaceSkillInstallAttempt）は中断済みのシグナルを使い回さず、
  // 独立した新しいシグナルで送られ、成功すること（1 回目と 2 回目の signal が別物）。
  it('allows timeout 0 while preserving caller cancellation and an independent receipt query', async () => {
    vi.useFakeTimers();
    const signals: Array<AbortSignal | null | undefined> = [];
    const fetch = vi.fn((_input: RequestInfo | URL, options?: RequestInit) => {
      signals.push(options?.signal);
      if (signals.length > 1)
        return Promise.resolve(
          Response.json({
            ...result,
            state: 'committed',
            phase: 'cleanup',
            workspaceId: 'owner',
          }),
        );
      return new Promise<Response>((_resolve, reject) =>
        options?.signal?.addEventListener(
          'abort',
          () => reject(options.signal?.reason),
          { once: true },
        ),
      );
    });
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch,
      fetchTimeoutMs: 5,
    });
    const controller = new AbortController();
    const operation = client
      .installWorkspaceConfigSkillArchive({
        name: 'example',
        data: new Uint8Array([1]),
        attemptId: id,
        timeoutMs: 0,
        signal: controller.signal,
      })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(130_001);
    expect(signals[0]?.aborted).toBe(false);
    controller.abort();
    expect(await operation).toMatchObject({
      attemptId: id,
      cause: { name: 'AbortError' },
    });
    expect(
      await client.getWorkspaceSkillInstallAttempt(id, { timeoutMs: 5000 }),
    ).toMatchObject({ state: 'committed' });
    expect(signals[1]).not.toBe(signals[0]);
    expect(signals[1]?.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  // 【補足】照会が 404 でも理由で扱いを分ける:
  //   - skill_install_attempt_unknown（その試行は存在しない）→ undefined を返す
  //   - workspace_mismatch（別ワークスペースの試行で参照できない）→ エラーとして reject
  // 「無い」と「見えない」を混同すると、利用者が誤って再インストールしてしまう恐れがある。
  it('distinguishes an unknown receipt from inaccessible ownership', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { code: 'skill_install_attempt_unknown' },
          { status: 404 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({ code: 'workspace_mismatch' }, { status: 404 }),
      );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    await expect(
      client.workspaceByCwd('/secondary').getWorkspaceSkillInstallAttempt(id),
    ).resolves.toBeUndefined();
    await expect(
      client.workspaceByCwd('/secondary').getWorkspaceSkillInstallAttempt(id),
    ).rejects.toMatchObject({ status: 404 });
  });

  // 【補足】ブラウザなどで XMLHttpRequest が使える環境では、アップロード進捗（onProgress）を
  // 得るため fetch ではなく XHR を使う。偽の XHR クラスを vi.stubGlobal で差し込み、
  // タイムアウト設定（既定 130 秒 / 0 なら無効）、進捗の通知、完了時の結果検証を確認する。
  // fetch は進捗イベントを提供しないため、この経路が必要になる。
  it.each([undefined, 0])(
    'uses XHR progress with native result validation and timeout %s',
    async (timeoutMs) => {
      class XHR {
        static latest: XHR;
        status = 200;
        responseText = JSON.stringify(result);
        timeout = 0;
        upload: { onprogress?: (event: Partial<ProgressEvent>) => void } = {};
        onload?: () => void;
        onerror?: () => void;
        ontimeout?: () => void;
        onabort?: () => void;
        open = vi.fn();
        setRequestHeader = vi.fn();
        send = vi.fn();
        abort() {
          this.onabort?.();
        }
        constructor() {
          XHR.latest = this;
        }
      }
      vi.stubGlobal('XMLHttpRequest', XHR);
      const client = new DaemonClient({
        baseUrl: 'http://daemon',
        fetchTimeoutMs: 7,
      });
      const progress = vi.fn();
      const operation = client.installWorkspaceConfigSkillArchive({
        name: 'example',
        data: new Blob(['zip']),
        attemptId: id,
        timeoutMs,
        onProgress: progress,
      });
      expect(XHR.latest.timeout).toBe(timeoutMs === 0 ? 0 : 130_000);
      XHR.latest.upload.onprogress?.({
        lengthComputable: true,
        loaded: 3,
        total: 3,
      });
      expect(progress).toHaveBeenCalledWith({ loaded: 3, total: 3 });
      XHR.latest.onload?.();
      await expect(operation).resolves.toEqual(result);
    },
  );
});
