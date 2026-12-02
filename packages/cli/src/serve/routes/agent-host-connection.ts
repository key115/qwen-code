/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Joining a coordinator without a restart (session-multi-agent design §3.5).
 *
 * Runtime side (`registerAgentHostRuntimeRoutes`), mounted whatever the
 * boot-time collaboration flag says: `GET hosts/service` describes this
 * daemon as a Host, `POST hosts/connect` makes it join a coordinator (and
 * remembers the connection across restarts), `DELETE hosts/connect` leaves.
 *
 * Coordinator side (`registerAgentHostRemoteConnectRoute`), gated with the
 * rest of collaboration: `POST hosts/remote-connect` mints an enrollment and
 * asks a remote daemon to connect back.
 *
 * 日本語
 * 再起動なしでコーディネーター（coordinator）に参加する機能（session-multi-agent 設計 §3.5）。
 *
 * ランタイム側（`registerAgentHostRuntimeRoutes`）: 起動時の連携（collaboration）フラグに関係なく
 * マウントされる。`GET hosts/service` はこのデーモンを Host として説明し、`POST hosts/connect` は
 * コーディネーターに参加させ（その接続を再起動後も記憶する）、`DELETE hosts/connect` は離脱させる。
 *
 * コーディネーター側（`registerAgentHostRemoteConnectRoute`）: 連携機能の他の部分と同じゲートで制御される。
 * `POST hosts/remote-connect` は登録用トークン（enrollment）を発行し、リモートのデーモンに
 * こちらへ接続し返すよう依頼する。
 *
 * 【補足】用語: Host＝実際にエージェント（qwen などのプログラム）を実行するデーモン、
 * コーディネーター＝複数の Host にターン（作業）を配るデーモン。登録元は server.ts / workspace-agents.ts。
 */

import type { Application, Request, RequestHandler, Response } from 'express';
import { HOST_PROTOCOL_VERSION } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { issueAgentHostEnrollment } from '@qwen-code/qwen-code-core/agents/workspace-agents/store.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { isLoopbackBind } from '../loopback-binds.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { AgentHostConnectionLookup } from '../agent-host-connections.js';
import {
  availablePrograms,
  getHostProgramProbe,
} from '../agent-host-programs.js';

// 【補足】サーバー URL を検証・正規化する。HTTPS 必須（HTTP はループバックか allowHttp 明示時のみ）、
// 認証情報・クエリ・フラグメントは禁止。末尾のスラッシュを取り除いて返す。
function serverUrl(value: unknown, allowHttp: boolean): string {
  if (typeof value !== 'string') throw new Error('A server URL is required.');
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        (allowHttp || isLoopbackBind(url.hostname))
      ))
  ) {
    throw new Error(
      'Use HTTPS; HTTP is allowed only when explicitly enabled for a trusted network. The URL must not contain credentials, a query, or a fragment.',
    );
  }
  return url.toString().replace(/\/+$/, '');
}

// 【補足】ループバック以外への平文 HTTP（＝ネットワーク上で盗聴されうる）かどうか。警告表示に使う。
function isCleartext(value: string): boolean {
  const url = new URL(value);
  return url.protocol === 'http:' && !isLoopbackBind(url.hostname);
}

// 【補足】リクエストから対象ワークスペースのランタイムを解決する関数の型。解決できない場合は
// 関数内でエラーレスポンスを送り undefined を返す約束。
type RuntimeFor = (req: Request, res: Response) => WorkspaceRuntime | undefined;

/**
 * Why a disconnect stopped nothing, and what helps. Retrying helps a
 * transient read error, not a permission, so the error itself is named. A
 * file that cannot be parsed stays that way until it is fixed or removed. A
 * newer version's file cannot be changed here, but this version does not
 * reconnect from it, so stopping this daemon ends the connection.
 *
 * 日本語
 * 切断で何も停止しなかった理由と、何が助けになるかを説明する。再試行は一時的な読み取りエラーには効くが
 * 権限エラーには効かないので、エラー自体を名指しする。解析できないファイルは修正か削除されるまでその
 * ままである。新しいバージョンのファイルはここでは変更できないが、このバージョンはそのファイルから
 * 再接続しないので、このデーモンを停止すれば接続は終わる。
 */
function disconnectRefusal(
  lookup: Exclude<AgentHostConnectionLookup, { kind: 'absent' }>,
  reason: string,
): string {
  if (lookup.kind === 'found') {
    return `Could not forget the saved connection, so nothing was stopped: ${reason}`;
  }
  const { code } = lookup.error as NodeJS.ErrnoException;
  if (code === 'ENEWERSCHEMA') {
    return `Could not forget the saved connection, so nothing was stopped: ${lookup.error.message} This version does not reconnect from that file, so the connection ends when this daemon stops.`;
  }
  if (code === 'ECORRUPT') {
    // With why forgetting failed (a read-only directory, a mount), which is
    //
    // 日本語
    // 忘れる（削除する）処理がなぜ失敗したか（読み取り専用ディレクトリ、マウントなど）も添える。
    // それが次の試行を妨げている原因だからである。
    // what stands in the way of the next try.
    return `Could not read the saved Agent Host connections, so nothing was stopped: ${lookup.error.message}. Fix or remove that file, then retry. Forgetting the connection failed with: ${reason}`;
  }
  return `Could not read the saved Agent Host connections, so nothing was stopped: ${lookup.error.message}`;
}

/** The saved connections were held by, or lost to, another writer. （保存済み接続が別の書き込み主に保持されている、または奪われた。） */
// 【補足】ELOCKED / ECOMPROMISED はファイルロック（proper-lockfile 等）由来のエラーコード【推測】。
function isStoreBusy(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ELOCKED' || code === 'ECOMPROMISED';
}

// 【補足】非同期処理の後で、ランタイムが差し替わっていないか（同一インスタンスで世代ガードが閉じていないか）を
// 確認する関数を作る。変わっていれば 409 を返し false。
function currentCheck(runtimeFor: RuntimeFor) {
  return (req: Request, res: Response, runtime: WorkspaceRuntime) => {
    const current = runtimeFor(req, res);
    if (!current) return false;
    if (current !== runtime || runtime.generationGuard?.closed) {
      res
        .status(409)
        .json({ error: 'Workspace runtime changed; retry the request.' });
      return false;
    }
    return true;
  };
}

/** This daemon's programs; a failed probe still reports qwen (its bridge). （このデーモンのプログラム一覧。プローブが失敗しても qwen（自身のブリッジ）は報告する。） */
async function probePrograms() {
  try {
    const programs = await getHostProgramProbe();
    const ids = availablePrograms(programs);
    return { programs, providers: ids.length > 0 ? ids : ['qwen'] };
  } catch {
    return { programs: [], providers: ['qwen'] };
  }
}

/**
 * `runtimeFor` must resolve and check trust only — not the collaboration
 * opt-in: being joined as a runtime does not depend on it (decision 5).
 *
 * 日本語
 * `runtimeFor` は解決と信頼（trust）チェックだけを行うこと — 連携のオプトインは確認しない:
 * ランタイムとして参加されることはそれに依存しない（決定事項 5）。
 */
export function registerAgentHostRuntimeRoutes(
  app: Application,
  prefix: string,
  runtimeFor: RuntimeFor,
  mutate: () => RequestHandler,
): void {
  const isCurrent = currentCheck(runtimeFor);

  /** → `{protocol: 2, workspaceCwd, programs: HostProgramProbe[], providers}` （このデーモンを Host として説明するレスポンス。） */
  app.get(`${prefix}/hosts/service`, async (req, res) => {
    const runtime = runtimeFor(req, res);
    if (!runtime) return;
    const { programs, providers } = await probePrograms();
    res.json({
      protocol: HOST_PROTOCOL_VERSION,
      workspaceCwd: runtime.workspaceCwd,
      programs,
      // Program ids; kept under the v1 name for older coordinators.
      // プログラム ID の一覧。古いコーディネーター向けに v1 時代の名前（providers）のまま残している。
      providers,
    });
  });

  /**
   * `{serverUrl, workspaceId, enrollmentToken, allowHttp?}` →
   * `{connected: true, saved, recorded, saveError?, workspaceCwd, providers}`.
   * Saved, so the daemon reconnects after a restart or a workspace reload;
   * `saved: false` says it will not, and why. `recorded` says the credential
   * records this join's token, so a rerun of it goes on and can retry the
   * save; a client must not advise that rerun when it is false.
   *
   * 日本語
   * 接続を保存するので、デーモンは再起動やワークスペース再読み込みの後に再接続する。
   * `saved: false` は再接続しないこととその理由を示す。`recorded` は、資格情報がこの参加のトークンを
   * 記録していることを示し、同じ参加を再実行すれば続行でき保存を再試行できる。false のときは、
   * クライアントはその再実行を勧めてはならない。
   * 【補足】処理の流れ: 入力検証 → agent-host-client.js を動的 import して接続開始 →
   * agent-host-connections.js で接続情報を保存 → ランタイムがまだ同じか再確認 → プログラム一覧を付けて応答。
   */
  app.post(`${prefix}/hosts/connect`, mutate(), async (req, res) => {
    const runtime = runtimeFor(req, res);
    if (!runtime) return;
    try {
      if (!runtime.generationGuard || runtime.generationGuard.closed) {
        res
          .status(409)
          .json({ error: 'Workspace runtime changed; retry the request.' });
        return;
      }
      const input = req.body ?? {};
      const allowHttp = input.allowHttp === true;
      const url = serverUrl(input.serverUrl, allowHttp);
      if (
        typeof input.workspaceId !== 'string' ||
        !input.workspaceId ||
        typeof input.enrollmentToken !== 'string' ||
        !input.enrollmentToken
      ) {
        throw new Error('Missing connection parameters.');
      }
      if (!isCurrent(req, res, runtime)) return;
      const { normalizeServerUrl, startAgentHostConnection } = await import(
        '../agent-host-client.js'
      );
      const { recorded } = await startAgentHostConnection({
        bridge: runtime.bridge,
        workspaceCwd: runtime.workspaceCwd,
        serverUrl: url,
        workspaceId: input.workspaceId,
        enrollmentToken: input.enrollmentToken,
        allowHttp,
        generationGuard: runtime.generationGuard,
      });
      const { findAgentHostConnection, saveAgentHostConnection } = await import(
        '../agent-host-connections.js'
      );
      const record = {
        serverUrl: normalizeServerUrl(url, allowHttp),
        workspaceId: input.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
        allowHttp,
      };
      const saveError = await saveAgentHostConnection(record).then(
        () => undefined,
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
      // Connected anyway; only the reconnect after a restart or a workspace
      // reload is lost, unless an earlier record for this connection still
      // stands. The answer stays a success, because the join is done: a
      // client that treated this as a failed join would re-issue a join
      // that already happened, which keeps the connection and attempts
      // only this save again — the remedy the warning points at when the
      // credential records this join's token (`recorded`). (Saving before
      // connecting would make the failure retryable, but a failed join
      // would then have to undo its record against a concurrent join or
      // disconnect of the same connection.)
      //
      // 日本語
      // いずれにせよ接続はできている。失われるのは再起動やワークスペース再読み込み後の再接続だけで、
      // この接続の以前の記録がまだ残っていればそれも失われない。参加は完了しているので応答は成功のままにする:
      // これを参加失敗と扱うクライアントは、既に済んだ参加を再発行してしまうが、それは接続を保ったまま
      // この保存だけを再試行することになる — 資格情報がこの参加のトークンを記録している場合（`recorded`）に
      // 警告が示す対処法である。（接続前に保存すれば失敗を再試行可能にできるが、その場合、参加に失敗したときに、
      // 同じ接続への並行した参加や切断と競合しながら記録を取り消す必要が出てくる。）
      const saved =
        saveError === undefined ||
        (await findAgentHostConnection(record)) !== undefined;
      if (saveError !== undefined) {
        writeStderrLine(
          `qwen serve: could not save the Agent Host connection: ${saveError}`,
        );
      }
      if (!isCurrent(req, res, runtime)) return;
      const { providers } = await probePrograms();
      res.json({
        connected: true,
        saved,
        recorded,
        ...(saved ? {} : { saveError }),
        workspaceCwd: runtime.workspaceCwd,
        providers,
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Connection failed.',
      });
    }
  });

  /**
   * `{serverUrl, workspaceId, allowHttp?}` → `{disconnected}`. Forgets the
   * connection, then stops it. The credential stays (the coordinator
   * revokes a Host); a later `connect` with a fresh token re-enrolls.
   *
   * 日本語
   * 接続を忘れて（保存から削除して）から停止する。資格情報は残る（Host の失効はコーディネーターが行う）。
   * 後で新しいトークンで `connect` すれば再登録される。
   */
  app.delete(`${prefix}/hosts/connect`, mutate(), async (req, res) => {
    const runtime = runtimeFor(req, res);
    if (!runtime) return;
    try {
      const input = req.body ?? {};
      const allowHttp = input.allowHttp === true;
      const url = serverUrl(input.serverUrl, allowHttp);
      if (typeof input.workspaceId !== 'string' || !input.workspaceId) {
        throw new Error('Missing connection parameters.');
      }
      const { normalizeServerUrl, stopAgentHostConnection } = await import(
        '../agent-host-client.js'
      );
      const { findAgentHostConnectionChecked, removeAgentHostConnection } =
        await import('../agent-host-connections.js');
      const target = {
        serverUrl: normalizeServerUrl(url, allowHttp),
        workspaceId: input.workspaceId,
        workspaceCwd: runtime.workspaceCwd,
        allowHttp,
      };
      // Forget first. The restore loop reconnects any connection it still
      // finds saved, so a stop followed by a failed removal would abort the
      // running turns and then come back a few seconds later.
      //
      // 日本語
      // まず忘れる。復元ループは保存されたままの接続を見つけると再接続するので、停止した後に削除が失敗すると、
      // 実行中のターンを中断したうえで数秒後に復活してしまう。
      const removed = await removeAgentHostConnection(target).catch(
        async (error: unknown) => {
          // A held lock clears soon, and another writer may be about to
          // change the file: answered as busy below, for the caller to
          // retry. So does a lock lost to another writer before this one
          // wrote. Past that, only stop a connection we can confirm is
          // forgotten: a readable file with no record (joined at boot, or a
          // join that was not saved) has nothing for the restore loop to
          // bring back, so stop it anyway. An UNREADABLE file is not "no
          // record" — the restore loop would reconnect and undo the
          // disconnect — so refuse rather than stop, saying why.
          //
          // 日本語
          // ロックが保持されているだけならすぐ解除されるし、別の書き込み主がファイルを変更しようとして
          // いるかもしれない: 下で busy として応答し、呼び出し元に再試行させる。こちらが書き込む前に別の
          // 書き込み主にロックを奪われた場合も同様。それ以外では、忘れたことを確認できる接続だけを停止する:
          // 読み取れるファイルに記録が無い（起動時に参加した、または保存されなかった参加）なら、復元ループが
          // 戻すものは無いので、そのまま停止してよい。読み取れないファイルは「記録が無い」ではない —
          // 復元ループが再接続して切断を取り消してしまう — ので、停止せずに理由を添えて拒否する。
          if (isStoreBusy(error)) throw error;
          const reason = error instanceof Error ? error.message : String(error);
          const lookup =
            (error as NodeJS.ErrnoException).code === 'ENEWERSCHEMA'
              ? { kind: 'unreadable' as const, error: error as Error }
              : await findAgentHostConnectionChecked(target);
          if (lookup.kind === 'absent') return false;
          throw new Error(disconnectRefusal(lookup, reason));
        },
      );
      const stopped = stopAgentHostConnection(target);
      res.json({ disconnected: stopped || removed });
    } catch (error) {
      if (isStoreBusy(error)) {
        res.status(503).json({
          error:
            'The saved Agent Host connections are busy, so nothing was stopped. Retry the request.',
        });
        return;
      }
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Disconnect failed.',
      });
    }
  });
}

// 【補足】コーディネーター側のルート登録。リモートデーモンの資格情報を使ってリモートに
// 「こちらのコーディネーターへ接続して」と依頼する。
export function registerAgentHostRemoteConnectRoute(
  app: Application,
  prefix: string,
  runtimeFor: RuntimeFor,
  mutate: () => RequestHandler,
): void {
  const isCurrent = currentCheck(runtimeFor);
  /**
   * `{remoteUrl, serverUrl, remoteCwd, remoteToken, allowHttp?, provider?}`.
   * `provider` is optional: a v2 remote reports what it has, and the
   * coordinator adds an agent per program once it heartbeats.
   *
   * 日本語
   * `provider` は省略可能: v2 のリモートは自分が持つものを報告し、コーディネーターはハートビートを
   * 受け取った時点でプログラムごとにエージェントを追加する。
   * 【補足】処理の流れ: 入力検証 → リモートの /service でプロトコル版とプログラムを確認 →
   * 平文なら警告 → 登録トークンを発行 → リモートの /connect にコールバック URL とトークンを渡す（最大 90 秒待つ）。
   */
  app.post(`${prefix}/hosts/remote-connect`, mutate(), async (req, res) => {
    const runtime = runtimeFor(req, res);
    if (!runtime) return;
    try {
      if (!runtime.generationGuard || runtime.generationGuard.closed) {
        res
          .status(409)
          .json({ error: 'Workspace runtime changed; retry the request.' });
        return;
      }
      const input = req.body ?? {};
      const remote = serverUrl(input.remoteUrl, input.allowHttp === true);
      const callback = serverUrl(input.serverUrl, input.allowHttp === true);
      if (
        typeof input.remoteCwd !== 'string' ||
        !input.remoteCwd.trim() ||
        typeof input.remoteToken !== 'string' ||
        !input.remoteToken.trim() ||
        (input.provider !== undefined && typeof input.provider !== 'string')
      )
        throw new Error(
          'Remote server credential and remote workspace are required.',
        );
      const endpoint = `${remote}/workspaces/${encodeURIComponent(input.remoteCwd)}/agent/hosts`;
      // 【補足】リモートの agent/hosts エンドポイントへの HTTP ヘルパー。ステータスコードごとに
      // 利用者向けの分かりやすいエラーメッセージへ変換する。リダイレクトは禁止（トークン漏洩防止）。
      const request = async (
        path: string,
        body?: unknown,
        timeoutMs = 20_000,
      ) => {
        const response = await fetch(`${endpoint}${path}`, {
          method: body ? 'POST' : 'GET',
          headers: {
            authorization: `Bearer ${input.remoteToken}`,
            'content-type': 'application/json',
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 404)
          throw new Error(
            'The remote server does not support Agent Host enrollment, or the workspace is not registered. Upgrade it, confirm the remote workspace, and retry.',
          );
        if (response.status === 401 || response.status === 403)
          throw new Error(
            'The remote credential is invalid, or the remote workspace is not authorized.',
          );
        if (!response.ok)
          throw new Error(
            `Remote connection failed (${response.status}). Check the remote server log and the coordinator callback URL.`,
          );
        return (await response.json()) as {
          protocol?: number;
          providers?: string[];
          connected?: boolean;
        };
      };
      const service = await request('/service');
      // A v1 remote would join but never run anything: this coordinator only
      // hands v2 turns out.
      //
      // 日本語
      // v1 のリモートは参加はするが何も実行しない: このコーディネーターは v2 のターンしか配らないため。
      if (service.protocol !== HOST_PROTOCOL_VERSION)
        throw new Error(
          'The remote server speaks an older Agent Host protocol. Upgrade it and retry.',
        );
      if (input.provider && !service.providers?.includes(input.provider))
        throw new Error(
          `The remote server does not have ${input.provider} installed.`,
        );
      if (!isCurrent(req, res, runtime)) return;
      // The enrollment token below crosses both legs; mirror the Host's
      // warning on this side, which is the one holding the secret.
      //
      // 日本語
      // 下の登録トークンは両方の経路を通る。秘密を持っているのはこちら側なので、Host 側と同じ警告を
      // こちらでも出す。
      if (isCleartext(remote) || isCleartext(callback))
        writeStderrLine(
          'WARNING: Agent Host HTTP demo mode sends the enrollment token, credentials, task content and results without encryption. Use only on a trusted network.',
        );
      const enrollment = await issueAgentHostEnrollment(runtime.workspaceCwd);
      if (!isCurrent(req, res, runtime)) return;
      // The remote probes its programs, enrolls and sends up to three
      // heartbeats (up to 10 s each), saves the connection, which can wait
      // about 13.5 s for its lock, and probes its programs again. Giving up
      // sooner would report a join that spent the token as failed.
      //
      // 日本語
      // リモートはプログラムをプローブし、登録し、最大 3 回のハートビート（各最大 10 秒）を送り、接続を
      // 保存し（ロック待ちで約 13.5 秒かかりうる）、もう一度プログラムをプローブする。それより早く
      // 諦めると、トークンを消費済みの参加を失敗として報告してしまう。
      const result = await request(
        '/connect',
        {
          serverUrl: callback,
          workspaceId: runtime.workspaceId,
          enrollmentToken: enrollment.token,
          allowHttp: input.allowHttp === true,
        },
        90_000,
      );
      if (!isCurrent(req, res, runtime)) return;
      if (!result.connected)
        throw new Error('The remote server did not confirm the connection.');
      res.json(result);
    } catch (error) {
      res.status(400).json({
        error:
          error instanceof Error
            ? error.message
            : 'Cannot reach the remote server.',
      });
    }
  });
}
