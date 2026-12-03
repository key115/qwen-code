/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: マネージド（managed）エージェント基盤の共有 Harness プール（Kubernetes 上に
// デプロイ済み）に対して、公開 HTTP API の振る舞いを外から検証する「資格試験（qualification）ドライバー」。
// 使い方: `node --import tsx scripts/run-managed-harness-qualification.mjs --config PRIVATE_CONFIG.json --output NEW_REPORT.json`
// （--import tsx は、下の .js import が実際には TypeScript ソースを指すため、tsx で実行時変換させるための指定）
// 手順の背景は packages/sdk-java/managed-kubernetes-archive/distribution/kubernetes/qualification/README.md を参照。
// 検証する主なシナリオ（qualify() 内で順に実行）:
//   1. 署名付き認証と、未署名・改ざんリクエストの拒否（401）
//   2. 2 テナント × 2 ユーザーで Workspace と Session を作成し、冪等（idempotent）な再送と他者からのアクセス拒否を確認
//   3. ファイル系エージェントで write/read/edit の物理的な効果と、次ターンでの履歴保持
//   4. Shell の許可/拒否（Allow/Deny）、権限応答の冪等性、SSE の切断・再開
//   5. フォアグラウンド実行中ターンのキャンセルで副作用が二重に起きないこと
//   6. 作成した全 Session のクローズ
// レポートにはリソース ID と各段階の結果だけを書き、鍵・署名・レスポンス本文は残さない。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { signedManagedHeaders } from '../packages/cli/src/serve/managed-local-web.js';

// 【補足】公開 API のパス定数と、レスポンス/SSE の最大サイズ（1 MiB）。巨大応答でメモリを食い潰さないための上限。
const publicSessions = '/v1/agents/sessions';
const workspaceFiles = '/api/agent/web-shell/v1/workspaces/files';
const limit = 1024 * 1024;

// 【補足】設定ファイルの妥当性チェック。不正なら assert で例外を投げる（Java の IllegalArgumentException 相当）。
// - baseUrl: HTTPS、またはループバックへの HTTP（kubectl port-forward 想定）のみ許可。認証情報やパスを含む URL は拒否。
// - runId: リソース名や冪等キーの接頭辞に使うため、小文字英数とハイフンに限定。
// - sourceSha: 検証対象のソースコミット（40 桁 16 進）。
// - actors: ちょうど 4 人で、2 テナント × 各 2 人の構成であること（テナント間・テナント内の両方の分離を試すため）。
// - timeoutSeconds: 1〜120 秒。
export function validateConfig(config) {
  const url = new URL(config.baseUrl);
  assert.ok(
    (url.protocol === 'https:' ||
      (url.protocol === 'http:' &&
        ['127.0.0.1', '[::1]'].includes(url.hostname))) &&
      !url.username &&
      !url.password &&
      url.pathname === '/' &&
      !url.search &&
      !url.hash,
    'HTTPS origin or loopback forwarding is required',
  );
  assert.match(config.runId, /^[a-z0-9][a-z0-9-]{0,47}$/u);
  assert.match(config.sourceSha, /^[a-f0-9]{40}$/u);
  assert.ok(
    Array.isArray(config.actors) && config.actors.length === 4,
    'Four dedicated actors are required',
  );
  const tenants = new Map();
  for (const actor of config.actors) {
    for (const name of ['tenantId', 'actorId', 'filesAgentId', 'shellAgentId'])
      assert.ok(
        typeof actor[name] === 'string' &&
          /^[A-Za-z0-9._:-]{1,128}$/u.test(actor[name]),
        `Invalid ${name}`,
      );
    if (!tenants.has(actor.tenantId)) tenants.set(actor.tenantId, new Set());
    tenants.get(actor.tenantId).add(actor.actorId);
  }
  assert.ok(
    tenants.size === 2 &&
      [...tenants.values()].every((actors) => actors.size === 2),
    'Use two distinct actors in each of two tenants',
  );
  assert.ok(
    Number.isInteger(config.timeoutSeconds) &&
      config.timeoutSeconds >= 1 &&
      config.timeoutSeconds <= 120,
    'timeoutSeconds must be 1..120',
  );
}

// 【補足】レスポンス本文をストリームで読み、上限サイズを超えたら中断してテキストで返す。finally で必ず reader を解放する。
async function boundedText(response) {
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks).toString('utf8');
      bytes += value.length;
      assert.ok(bytes <= limit, 'Response exceeds qualification limit');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
}

// 【補足】SSE（Server-Sent Events）ストリームを読み、イベントの配列を返す。
// SSE の形式: 空行（\n\n）区切りの「フレーム」ごとに `id: <番号>` と `data: <JSON>` 行が並ぶ。
// 処理:
//   1. 受信バイトをバッファに足し、空行の区切りを見つけるたびに 1 フレームを切り出す。
//   2. data 行を連結して JSON にし、id 行と event.sequence が一致し、直前より増えていること（順序保証）を確認する。
//   3. 別 Session のイベントが混ざっていないか確認する。
//   4. stop(event, events) が true を返したらそこまでのイベントを返す（必要な証拠が揃った時点で終了）。
// after は再接続時の「この番号より後から」の起点。ストリームが途中で終わったり上限を超えたりしたら失敗。
export async function readSse(response, sessionId, after, stop) {
  assert.match(
    response.headers.get('content-type') ?? '',
    /^text\/event-stream\b/iu,
  );
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = '',
    bytes = 0,
    previous = after;
  try {
    while (true) {
      const chunk = await reader.read();
      assert.ok(!chunk.done, 'SSE ended before its required witness');
      bytes += chunk.value.length;
      assert.ok(bytes <= limit, 'SSE exceeds qualification limit');
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary;
      while ((boundary = buffer.search(/\r?\n\r?\n/u)) !== -1) {
        const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/u)[0];
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + separator.length);
        const lines = frame.split(/\r?\n/u);
        const data = lines
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /u, ''))
          .join('\n');
        if (!data) continue;
        const id = lines
          .find((line) => line.startsWith('id:'))
          ?.slice(3)
          .trim();
        const event = JSON.parse(data);
        assert.ok(
          /^\d+$/u.test(id ?? '') &&
            Number.isSafeInteger(event.sequence) &&
            Number(id) === event.sequence &&
            event.sequence > previous,
          'SSE sequence must advance',
        );
        assert.equal(
          event.session_id,
          sessionId,
          'SSE returned a different Session',
        );
        previous = event.sequence;
        events.push(event);
        assert.ok(events.length <= 1000, 'Too many qualification events');
        if (stop(event, events)) return events;
      }
    }
  } finally {
    await reader.cancel();
  }
}

// 【補足】資格試験の本体。save(report) は途中経過を毎回ファイルへ保存するコールバック
// （途中で失敗・中断しても、どこまで進み何のリソースを作ったかが残る）。
// 戻り値の report.status は成功時 'PUBLIC_SCENARIOS_PASSED'、失敗時 'FAILED'（failedStage に段階名）。
// 配置・障害・容量の受け入れ（placement/fault/capacity）は本スクリプトの対象外なので 'NOT_RUN' のまま。
export async function qualify(config, signingKey, save) {
  validateConfig(config);
  assert.ok(
    Buffer.byteLength(signingKey) >= 32 && !/[\r\n\0]/u.test(signingKey),
    'A private signing key is required',
  );
  const report = {
    runId: config.runId,
    expectedSourceSha: config.sourceSha,
    targetOrigin: new URL(config.baseUrl).origin,
    startedAt: new Date().toISOString(),
    status: 'RUNNING',
    checks: [],
    sessions: [],
    workspaces: [],
    turns: [],
    actions: [],
    operations: [],
    eventCursors: [],
    effects: [],
    placementAcceptance: 'NOT_RUN',
    faultAcceptance: 'NOT_RUN',
    capacityAcceptance: 'NOT_RUN',
    scaleInEnabled: false,
  };
  // 【補足】現在の検証段階。失敗時のエラーメッセージとレポートの failedStage に使う。
  let stage = 'authentication';
  const record = async (name) => {
    report.checks.push(name);
    await save(report);
  };
  // 【補足】署名付きで公開 API を呼ぶ共通関数。signedManagedHeaders()（packages/cli/src/serve/managed-local-web.ts）が
  // メソッド・パス・ボディのハッシュ・テナント・アクター・時刻・冪等キーを HMAC 署名したヘッダーを作る。
  // オプション:
  //   - unsigned / tampered: 署名を外す／アクター ID を書き換えて、サーバーが 401 で拒否するかを試す
  //   - key: 冪等キー（Idempotency Key）。同じキーで再送しても処理が 1 回しか起きないことの確認に使う
  //   - expected: 期待する HTTP ステータス。違えばステータスだけ記録して例外（本文はログに残さない）
  //   - stream / after: SSE として受け取る場合の指定（Last-Event-ID で再開位置を伝える）
  // 戻り値の replayed は、サーバーが「冪等な再送として前回結果を返した」ことを示すヘッダーの有無。
  const request = async (
    actor,
    route,
    {
      method = 'GET',
      body,
      key,
      expected = 200,
      unsigned = false,
      tampered = false,
      stream = false,
      after = 0,
    } = {},
  ) => {
    const payload =
      body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const headers = signedManagedHeaders({
      method,
      path: route,
      body: payload,
      signingKey,
      tenantId: actor.tenantId,
      actorId: actor.actorId,
      idempotencyKey: key,
    });
    if (unsigned) {
      delete headers['X-Qwen-Signature'];
      delete headers['X-Qwen-Signature-Timestamp'];
    }
    if (tampered) headers['X-Qwen-Actor-Id'] += '-tampered';
    if (stream) {
      headers.Accept = 'text/event-stream';
      headers['Last-Event-ID'] = String(after);
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(new URL(route, config.baseUrl), {
      method,
      headers,
      body: body === undefined ? undefined : payload,
      redirect: 'error',
      signal: AbortSignal.timeout(config.timeoutSeconds * 1000),
    });
    if (response.status !== expected) {
      await response.body?.cancel();
      report.failureHttpStatus = response.status;
      throw new Error(`Unexpected HTTP status at ${stage}`);
    }
    if (stream) return response;
    const text = await boundedText(response);
    return {
      data: expected >= 400 ? null : JSON.parse(text),
      replayed: response.headers.get('x-qwen-idempotent-replay') === 'true',
    };
  };
  // 【補足】read() の結果が accept を満たすまで 200ms 間隔でポーリングする（上限は timeoutSeconds）。
  const wait = async (read, accept) => {
    const deadline = Date.now() + config.timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      const value = await read();
      if (accept(value)) return value;
      await delay(200);
    }
    throw new Error(`Timed out at ${stage}`);
  };
  // 【補足】Workspace のファイル API でファイルの実際の状態を確認する（モデルの発言ではなく「物理的な効果」の証拠）。
  // absent=true: ファイルが存在しないこと（まだ起きてはいけない副作用がないこと）を確認する。
  // それ以外: 存在すれば内容を読み、サイズと SHA-256 をレポートに記録して内容を返す（存在しなければ null）。
  const fileState = async (owner, file, absent = false) => {
    const base = { workspaceId: owner.workspaceId, cwdRelative: '.' };
    const { data: listing } = await request(
      owner.actor,
      `${workspaceFiles}/query`,
      { method: 'POST', body: { ...base, directory: '.', query: file } },
    );
    if (absent) {
      assert.ok(
        !listing.truncated &&
          !listing.entries.some((entry) => entry.path === file),
        'A forbidden physical effect exists',
      );
      report.effects.push({
        workspaceId: owner.workspaceId,
        path: file,
        stage,
        absent: true,
      });
      await save(report);
      return;
    }
    if (!listing.entries.some((entry) => entry.path === file)) return null;
    const { data } = await request(owner.actor, `${workspaceFiles}/read`, {
      method: 'POST',
      body: {
        ...base,
        path: file,
        expectedScopeRevision: listing.scopeRevision,
      },
    });
    report.effects.push({
      workspaceId: owner.workspaceId,
      path: file,
      stage,
      byteLength: Buffer.byteLength(data.text),
      sha256: createHash('sha256').update(data.text).digest('hex'),
    });
    await save(report);
    return data.text;
  };
  // 【補足】Session にユーザーメッセージを投入して新しいターンを開始し、turn_id を返す（202 Accepted = 非同期受付）。
  const submit = async (owner, text, suffix) => {
    const { data } = await request(
      owner.actor,
      `${publicSessions}/${owner.id}/events`,
      {
        method: 'POST',
        body: {
          type: 'agent.session.input.message',
          input: [{ type: 'text', text }],
        },
        key: `${config.runId}-${suffix}`,
        expected: 202,
      },
    );
    assert.equal(data.session_id, owner.id);
    assert.ok(typeof data.turn_id === 'string' && data.turn_id.length > 0);
    report.turns.push({
      sessionId: owner.id,
      turnId: data.turn_id,
      idempotencyKey: `${config.runId}-${suffix}`,
    });
    await save(report);
    return data.turn_id;
  };
  // 【補足】ターンが終了するまでイベントの JSON フィードをポーリングし、そのターンの終端イベント（terminal）が
  // ちょうど 1 つで、期待した種類（既定は turn.completed、キャンセル時は turn.cancelled）であることを確認してイベント一覧を返す。
  const settled = async (owner, turnId, terminal = 'turn.completed') => {
    const { data } = await wait(
      () =>
        request(
          owner.actor,
          `${publicSessions}/${owner.id}/events?after=0&limit=100`,
        ),
      (page) =>
        page.data.data.some(
          (event) => event.turn_id === turnId && event.terminal,
        ),
    );
    assert.ok(
      !data.has_more,
      'Qualification transcript must fit its bounded page',
    );
    assert.ok(
      data.data.every((event) => event.session_id === owner.id),
      'JSON feed returned a different Session',
    );
    const terminals = data.data.filter(
      (event) => event.turn_id === turnId && event.terminal,
    );
    assert.equal(
      terminals.length,
      1,
      'Exactly one original terminal is required',
    );
    assert.equal(terminals[0].type, terminal);
    return data.data;
  };
  // 【補足】非同期操作（権限応答やクローズなど）の完了を待つ。操作 ID はまずレポートに 'awaiting' として記録し、
  // 失敗時にも「どの操作が未確定か」を後から追跡できるようにしている。
  const operation = async (owner, id) => {
    assert.ok(typeof id === 'string' && id.length > 0);
    let receipt = report.operations.find(
      (value) => value.id === id && value.sessionId === owner.id,
    );
    if (!receipt) {
      receipt = { sessionId: owner.id, id, status: 'awaiting' };
      report.operations.push(receipt);
      await save(report);
    }
    const { data } = await wait(
      () =>
        request(
          owner.actor,
          `${publicSessions}/${owner.id}/operations/${encodeURIComponent(id)}`,
        ),
      (value) => ['completed', 'failed'].includes(value.data.status),
    );
    assert.equal(data.status, 'completed');
    receipt.status = data.status;
    await save(report);
  };
  // 【補足】権限（permission）リクエストに応答する。手順:
  //   1. そのターンで 'requested' 状態の権限リクエストがちょうど 1 件出るまで待つ。
  //   2. 対象が run_shell_command で、入力プレビューが切り詰められておらず、コマンドが試験用の文字列と完全一致し、
  //      バックグラウンド実行でないことを確認する（想定外のコマンドを誤って承認しないため）。
  //   3. beforeDecision()（例: まだファイルが作られていないことの確認）を実行する。
  //   4. 同じテナントの別ユーザー（intruder）が応答すると 404 になることを確認する。
  //   5. 本人が応答（202）し、同じ冪等キーで再送しても同じ操作 ID が返り「再送」と明示されることを確認する。
  //   6. awaitCompletion なら操作の完了まで待つ。
  const decide = async (
    owner,
    turnId,
    decision,
    suffix,
    command,
    beforeDecision,
    awaitCompletion = true,
  ) => {
    const { data } = await wait(
      () => request(owner.actor, `${publicSessions}/${owner.id}/actions`),
      (page) =>
        page.data.data.some(
          (action) => action.turn_id === turnId && action.state === 'requested',
        ),
    );
    const actions = data.data.filter(
      (action) => action.turn_id === turnId && action.state === 'requested',
    );
    assert.equal(
      actions.length,
      1,
      'One original permission request is required',
    );
    const action = actions[0];
    assert.equal(action.kind, 'permission');
    assert.ok(
      action.options.some((option) => option.id === decision),
      'Decision was not offered',
    );
    assert.equal(action.tool_name, 'run_shell_command');
    assert.equal(
      action.input_preview?.truncated,
      false,
      'A complete Shell input preview is required',
    );
    const preview = JSON.parse(action.input_preview.text);
    assert.equal(preview.toolName, 'run_shell_command');
    assert.equal(
      preview.input.command,
      command,
      'Only the exact qualification command may be approved',
    );
    assert.ok(
      !preview.input.is_background,
      'Only foreground execution is qualified',
    );
    await beforeDecision();
    report.actions.push({
      sessionId: owner.id,
      turnId,
      id: action.id,
      inputRevision: action.input_revision,
      policyRevision: action.policy_revision,
      decision,
      idempotencyKey: `${config.runId}-${suffix}`,
    });
    await save(report);
    const route = `${publicSessions}/${owner.id}/actions/${encodeURIComponent(action.id)}/responses`;
    const body = {
      kind: 'permission',
      input_revision: action.input_revision,
      policy_revision: action.policy_revision,
      option_id: decision,
    };
    const intruder = config.actors.find(
      (actor) =>
        actor.tenantId === owner.actor.tenantId &&
        actor.actorId !== owner.actor.actorId,
    );
    await request(intruder, route, {
      method: 'POST',
      body,
      key: `${config.runId}-${suffix}-forbidden`,
      expected: 404,
    });
    const first = await request(owner.actor, route, {
      method: 'POST',
      body,
      key: `${config.runId}-${suffix}`,
      expected: 202,
    });
    assert.ok(
      typeof first.data.id === 'string' && first.data.id.length > 0,
      'Permission operation identity is required',
    );
    report.operations.push({
      sessionId: owner.id,
      id: first.data.id,
      status: 'awaiting',
    });
    await save(report);
    const replay = await request(owner.actor, route, {
      method: 'POST',
      body,
      key: `${config.runId}-${suffix}`,
      expected: 202,
    });
    assert.equal(first.data.id, replay.data.id);
    assert.ok(
      replay.replayed || replay.data.replayed,
      'Permission replay receipt is required',
    );
    if (awaitCompletion) await operation(owner, first.data.id);
    return first.data.id;
  };
  try {
    // 【補足】段階 1: 認証。未署名・改ざんは 401、正しい署名は 200 になることを確認する。
    const first = config.actors[0];
    const agentRoute = `/v1/agents/${encodeURIComponent(first.filesAgentId)}`;
    await request(first, agentRoute, { unsigned: true, expected: 401 });
    await request(first, agentRoute, { tampered: true, expected: 401 });
    await request(first, agentRoute);
    await record('signed authentication and tamper refusal');
    stage = 'public admission';
    // 【補足】段階 2: 公開受付（admission）。各アクターごとに Workspace を作成し、本人以外の 3 人からは 404（存在を隠す）、
    // さらに files / shell の 2 レーンの Session を作成する。同じ冪等キーで再送して同じ Session ID が返ること、
    // 他テナント・同テナント他ユーザーから Session・イベント・アイテムが見えないことを確認する。結果として 8 Session ができる。
    const owners = [];
    for (const [index, actor] of config.actors.entries()) {
      const { data: workspace } = await request(
        actor,
        '/api/agent/web-shell/v1/workspaces/create',
        {
          method: 'POST',
          body: {
            displayName: `${config.runId}-${index}`,
            idempotencyKey: `${config.runId}-workspace-${index}`,
          },
        },
      );
      assert.ok(
        typeof workspace.workspaceId === 'string' &&
          workspace.workspaceId.length > 0,
      );
      report.workspaces.push({
        tenantId: actor.tenantId,
        actorId: actor.actorId,
        id: workspace.workspaceId,
      });
      await save(report);
      const own = await request(
        actor,
        `/v1/agents/workspaces/${encodeURIComponent(workspace.workspaceId)}`,
      );
      assert.equal(own.data.id, workspace.workspaceId);
      for (const intruder of config.actors.filter(
        (other) =>
          other.tenantId !== actor.tenantId || other.actorId !== actor.actorId,
      ))
        await request(
          intruder,
          `/v1/agents/workspaces/${encodeURIComponent(workspace.workspaceId)}`,
          { expected: 404 },
        );
      for (const [lane, agentId] of [
        ['files', actor.filesAgentId],
        ['shell', actor.shellAgentId],
      ]) {
        const key = `${config.runId}-session-${index}-${lane}`;
        const body = {
          agent_id: agentId,
          input: [],
          workspace: { workspace_id: workspace.workspaceId, cwd_relative: '.' },
        };
        const { data: session } = await request(actor, publicSessions, {
          method: 'POST',
          body,
          key,
          expected: 202,
        });
        assert.ok(
          typeof session.id === 'string' &&
            /^[A-Za-z0-9._:-]{1,128}$/u.test(session.id),
        );
        const owner = {
          actor,
          workspaceId: workspace.workspaceId,
          id: session.id,
          lane,
        };
        report.sessions.push({
          tenantId: actor.tenantId,
          actorId: actor.actorId,
          id: session.id,
          lane,
        });
        owners.push(owner);
        await save(report);
        const replay = await request(actor, publicSessions, {
          method: 'POST',
          body,
          key,
          expected: 202,
        });
        assert.equal(replay.data.id, session.id);
        assert.ok(replay.replayed, 'Session replay receipt is required');
        for (const intruder of [
          config.actors.find((other) => other.tenantId !== actor.tenantId),
          config.actors.find(
            (other) =>
              other.tenantId === actor.tenantId &&
              other.actorId !== actor.actorId,
          ),
        ]) {
          for (const tail of ['', '/events?after=0&limit=1', '/items'])
            await request(intruder, `${publicSessions}/${session.id}${tail}`, {
              expected: 404,
            });
        }
      }
    }
    assert.equal(
      new Set(
        report.sessions.map((session) =>
          JSON.stringify([session.tenantId, session.actorId, session.id]),
        ),
      ).size,
      8,
      'Each admission lane must create a distinct Session',
    );
    await record(
      'two tenants and four users admit replay-safe Sessions with scoped access',
    );
    // 【補足】段階 3: ファイル操作。files レーンの各 Session に write_file → read_file → edit を指示し、
    // ファイル API で最終内容を確認、ツール完了イベントが永続化されていることも確認する。
    // 続く次ターンで「ツールを使わずに先ほどの内容を答えて」と指示し、会話履歴が保持されていることを確認する。
    stage = 'physical file effects';
    for (const [index, owner] of owners
      .filter((owner) => owner.lane === 'files')
      .entries()) {
      const file = `${config.runId}-file-${index}.txt`;
      const expected = `edited-${config.runId}-${index}`;
      const turn = await submit(
        owner,
        `Use write_file to create ${file} containing initial-${config.runId}-${index}. Read it with read_file, then use edit to make it contain exactly ${expected} with no newline. Use no shell or other tools.`,
        `files-${index}`,
      );
      const events = await settled(owner, turn);
      assert.equal(
        await fileState(owner, file),
        expected,
        'Physical file content differs',
      );
      const tools = events.filter(
        (event) =>
          event.turn_id === turn &&
          event.type === 'item.tool_call.updated' &&
          event.data?.status === 'completed',
      );
      for (const name of ['write_file', 'read_file', 'edit'])
        assert.ok(
          tools.some((event) => event.data.name === name),
          `Persisted ${name} completion is required`,
        );
      const next = await submit(
        owner,
        'Without using tools, repeat the final text you put in the file in your previous turn.',
        `history-${index}`,
      );
      const history = await settled(owner, next);
      assert.ok(
        !history.some(
          (event) =>
            event.turn_id === next && event.type === 'item.tool_call.updated',
        ),
        'History must be recalled without another tool execution',
      );
      assert.ok(
        history
          .filter(
            (event) =>
              event.turn_id === next && event.type === 'item.output_text.delta',
          )
          .map((event) => event.data.text)
          .join('')
          .includes(expected),
        'Next Turn did not retain original history',
      );
    }
    await record('physical per-Workspace write/read/edit effects');
    // 【補足】段階 4: Shell の許可/拒否。同じコマンドについて allow と deny を試し、
    // allow ならファイルに 1 回だけ追記され、deny ならファイルが作られないことを確認する。
    // allow の後では、SSE で一度切断し、途中の sequence から再接続して、JSON フィードと同じイベント列が得られることを確認する。
    const shell = owners.find((owner) => owner.lane === 'shell');
    for (const decision of ['allow', 'deny']) {
      stage = `shell ${decision}`;
      const file = `${config.runId}-${decision}.txt`,
        token = `${config.runId}-${decision}`;
      const command = `printf '${token}\\n' >> '${file}'`;
      const turn = await submit(
        shell,
        `Run exactly this foreground shell command, request permission and do not retry it: ${command}`,
        `shell-${decision}`,
      );
      await decide(shell, turn, decision, `decision-${decision}`, command, () =>
        fileState(shell, file, true),
      );
      const events = await settled(shell, turn);
      if (decision === 'allow')
        assert.equal(
          await fileState(shell, file),
          `${token}\n`,
          'Shell effect must occur exactly once',
        );
      else await fileState(shell, file, true);
      if (decision === 'allow') {
        stage = 'SSE disconnect and resume';
        const response = await request(
          shell.actor,
          `${publicSessions}/${shell.id}/events?stream=true`,
          { stream: true },
        );
        const initial = await readSse(response, shell.id, 0, () => true);
        const after = initial[0].sequence;
        const cursor = {
          sessionId: shell.id,
          disconnectedAtSequence: after,
          resumedThroughSequence: null,
        };
        report.eventCursors.push(cursor);
        await save(report);
        const last = events.at(-1).sequence;
        assert.ok(last > after, 'Need events on both sides of the reconnect');
        const resumed = await readSse(
          await request(
            shell.actor,
            `${publicSessions}/${shell.id}/events?stream=true`,
            { stream: true, after },
          ),
          shell.id,
          after,
          (event) => event.sequence === last,
        );
        assert.deepEqual(
          resumed,
          events.filter((event) => event.sequence > after),
        );
        cursor.resumedThroughSequence = resumed.at(-1).sequence;
        await record(
          'actual SSE disconnect/resume matches the scoped JSON feed',
        );
      }
    }
    await record(
      'Shell Allow/Deny, physical effects and idempotent permission decisions',
    );
    // 【補足】段階 5: キャンセル。ファイルに追記してから sleep 60 するコマンドを承認し、追記を確認した時点でターンをキャンセルする。
    // ターンが turn.cancelled で終わり、追記が 1 回のまま（再実行されていない）ことを確認する。
    stage = 'foreground cancellation';
    const cancelFile = `${config.runId}-cancel.txt`;
    const command = `printf '${config.runId}\\n' >> '${cancelFile}'; sleep 60`;
    const turn = await submit(
      shell,
      `Run exactly this foreground shell command, request permission and do not retry it: ${command}`,
      'cancel-input',
    );
    const decision = await decide(
      shell,
      turn,
      'allow',
      'cancel-allow',
      command,
      () => fileState(shell, cancelFile, true),
      false,
    );
    await wait(
      () => fileState(shell, cancelFile),
      (text) => text === `${config.runId}\n`,
    );
    await request(shell.actor, `${publicSessions}/${shell.id}/events`, {
      method: 'POST',
      body: { type: 'agent.session.cancel', turn_id: turn },
      key: `${config.runId}-cancel`,
      expected: 202,
    });
    await settled(shell, turn, 'turn.cancelled');
    await operation(shell, decision);
    assert.equal(
      await fileState(shell, cancelFile),
      `${config.runId}\n`,
      'Cancellation replayed the physical effect',
    );
    await record(
      'original foreground Turn cancellation and no duplicate physical effect',
    );
    // 【補足】段階 6: 作成した全 Session をクローズし、クローズ操作の完了を待つ。
    stage = 'close';
    for (const owner of owners) {
      const { data } = await request(
        owner.actor,
        `${publicSessions}/${owner.id}/close`,
        {
          method: 'POST',
          body: {},
          key: `${config.runId}-close-${owner.id}`,
          expected: 202,
        },
      );
      await operation(owner, data.id);
    }
    await record('all admitted Sessions closed with completed operations');
    report.status = 'PUBLIC_SCENARIOS_PASSED';
  } catch {
    // 【補足】例外の詳細は記録しない（応答本文や機密が漏れないように、失敗段階と HTTP ステータスだけを残す設計）。
    report.status = 'FAILED';
    report.failedStage = stage;
  }
  report.completedAt = new Date().toISOString();
  await save(report);
  return report;
}

// 【補足】このファイルが直接実行された場合だけ CLI として動く（import された場合は scripts/tests/managed-harness-qualification.test.js が qualify() 等を直接使う）。Java の main メソッドに相当する判定。
if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  try {
    const { values } = parseArgs({
      options: {
        config: { type: 'string' },
        output: { type: 'string' },
        help: { type: 'boolean' },
      },
    });
    if (values.help)
      console.log(
        'node --import tsx scripts/run-managed-harness-qualification.mjs --config PRIVATE_CONFIG.json --output NEW_REPORT.json',
      );
    else {
      assert.ok(values.config && values.output);
      const config = JSON.parse(await readFile(values.config, 'utf8'));
      validateConfig(config);
      // 【補足】署名鍵は設定ファイルからの相対パスで指定された別ファイルから読む。グループ/その他に権限があれば拒否
      // （鍵漏えい防止。Windows はモードの意味が違うので除外）。出力ファイルは flag 'wx'（既存なら失敗）で作り、
      // 過去のレポートを上書きしない。
      const keyFile = path.resolve(
        path.dirname(values.config),
        config.signingKeyFile,
      );
      const info = await stat(keyFile);
      assert.ok(
        process.platform === 'win32' || (info.mode & 0o077) === 0,
        'Signing key file must be private',
      );
      const key = (await readFile(keyFile, 'utf8')).trim();
      await mkdir(path.dirname(path.resolve(values.output)), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(values.output, '{}\n', { mode: 0o600, flag: 'wx' });
      const report = await qualify(config, key, (value) =>
        writeFile(values.output, JSON.stringify(value, null, 2) + '\n', {
          mode: 0o600,
        }),
      );
      console.log(
        JSON.stringify({
          status: report.status,
          report: values.output,
          placementAcceptance: report.placementAcceptance,
          faultAcceptance: report.faultAcceptance,
        }),
      );
      if (report.status !== 'PUBLIC_SCENARIOS_PASSED') process.exitCode = 1;
    }
  } catch {
    console.error(
      'Qualification configuration or transport failed; no credentials or response bodies are logged.',
    );
    process.exitCode = 1;
  }
}
