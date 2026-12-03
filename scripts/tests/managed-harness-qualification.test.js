/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import {
  qualify,
  readSse,
  validateConfig,
} from '../run-managed-harness-qualification.mjs';

// 【補足】このファイルの役割: scripts/run-managed-harness-qualification.mjs（Managed Agent
// サーバーの「適格性確認（qualification）」ハーネス）のテスト。このハーネスは、デプロイ済みの
// Managed Agent サーバーへ HMAC 署名付き HTTP リクエストを送り、認証・テナント分離・冪等性
// （idempotency）・ファイル書き込みの実効果・シェル実行の許可/拒否・SSE の切断と再開・
// キャンセルなどの公開シナリオが仕様どおり動くかを検証し、結果をレポート（JSON）にまとめる。
// 本物の Java サーバーを起動する代わりに、Node の http モジュールで同じ HTTP 契約を真似る
// 偽サーバー（下の fixture()）を立て、正常系と「わざと壊した」異常系の両方で qualify() を走らせる。
// テスト対象の公開関数:
// - validateConfig(): 設定の安全性チェック（リクエスト送信前に危険な設定を弾く）
// - qualify(): 全シナリオを順に実行してレポートを返す本体
// - readSse(): SSE（Server-Sent Events）ストリームを上限付きで読み取るパーサー

// 【補足】HMAC 署名用の共有鍵。qualify() は 32 バイト以上の鍵を要求する。
// レポートにこの鍵や署名値が漏れていないかも後で検証する。
const key = 'qualification-test-signing-key-32-bytes';
// 【補足】テスト用の利用者（actor）を作るヘルパー。tenantId（テナント=組織単位）と
// actorId（利用者）の組で身元を表し、ファイル操作用・シェル操作用のエージェント ID を持つ。
const actor = (tenantId, actorId) => ({
  tenantId,
  actorId,
  filesAgentId: 'files-agent',
  shellAgentId: 'shell-agent',
});
// 【補足】正常な設定の基準値。validateConfig() は「2 テナント × 各 2 利用者 = 4 actor」を
// 必須とする（テナント間・利用者間でデータが見えないこと＝分離を確かめるため）。
// baseUrl の 127.0.0.1:1 はダミーで、実際のテストでは fixture の URL に差し替える。
const config = {
  baseUrl: 'http://127.0.0.1:1',
  runId: 'qualification-test',
  sourceSha: 'a'.repeat(40),
  timeoutSeconds: 2,
  actors: [
    actor('tenant-a', 'owner-a'),
    actor('tenant-a', 'owner-b'),
    actor('tenant-b', 'owner-a'),
    actor('tenant-b', 'owner-b'),
  ],
};

// 【補足】Managed Agent サーバーの HTTP API を模した偽サーバーを起動する。
// 引数 fault は { missingReplay: true } のような「故障注入」フラグのオブジェクトで、
// 指定したフラグに応じてわざと仕様違反の応答を返す。ハーネスがそれを見逃さず
// FAILED と判定できるか（fail closed）を検証するために使う。
// 状態はすべてメモリ上の Map に保持する:
// - workspaces: ワークスペース（ファイル置き場）。owner に作成者の身元を持つ
// - sessions: エージェントのセッション。イベント列・権限要求（actions）を持つ
// - mutations: 冪等キー（Idempotency-Key）→ 結果 ID。同じキーの再送を「再実行」でなく「再生（replay）」にする
// - operations: 非同期操作（権限応答・close）の状態
// 戻り値は { url, requests, streamReaders, sessions, close }。
async function fixture(fault) {
  const workspaces = new Map(),
    sessions = new Map(),
    mutations = new Map(),
    operations = new Map();
  const requests = [],
    streamReaders = [];
  let turnCounter = 0;
  // 【補足】リクエストごとの処理の流れ:
  // 1. ボディを全部読み込み JSON として解釈
  // 2. ヘッダーの tenant/actor・タイムスタンプ・ボディの SHA-256・冪等キーなどから
  //    正準文字列（canonical）を組み立てて HMAC-SHA256 で期待署名を計算し、
  //    x-qwen-signature と一致しなければ 401（署名改ざん・無署名の拒否を再現）
  // 3. URL パスでルーティングし、所有者以外のアクセスには 404 を返す（テナント分離の再現）
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      const url = new URL(req.url, 'http://127.0.0.1');
      const tenant = req.headers['x-qwen-tenant-id'],
        user = req.headers['x-qwen-actor-id'];
      const identity = `${tenant}:${user}`,
        mutation = req.headers['idempotency-key'];
      const canonical = [
        'qwen-broker-auth-v1',
        req.method,
        url.pathname,
        url.search.slice(1),
        tenant,
        user,
        req.headers['x-qwen-signature-timestamp'],
        createHash('sha256').update(raw).digest('hex'),
        mutation ?? '',
      ].join('\n');
      const signature = `v1=${createHmac('sha256', key).update(canonical).digest('hex')}`;
      const json = (status, data, replay = false) => {
        res.writeHead(status, {
          'content-type': 'application/json',
          'x-qwen-idempotent-replay': String(replay),
        });
        res.end(JSON.stringify(data));
      };
      // 【補足】ステータスコードと JSON を返すヘルパー。replay=true のときは
      // x-qwen-idempotent-replay ヘッダーで「冪等キーの再送に対する再生応答」であることを示す。
      requests.push({ method: req.method, path: url.pathname, identity });
      if (req.headers['x-qwen-signature'] !== signature)
        return json(401, { code: 'unauthorized' });
      if (url.pathname === '/v1/agents') return json(405, {});
      if (url.pathname === '/v1/agents/files-agent' && req.method === 'GET')
        return json(200, { id: 'files-agent', object: 'agent' });
      // 【補足】ワークスペース作成。同じ身元＋同じ idempotencyKey なら既存のものを返す（冪等）。
      if (url.pathname === '/api/agent/web-shell/v1/workspaces/create') {
        let workspace = [...workspaces.values()].find(
          (value) => value.key === `${identity}:${body.idempotencyKey}`,
        );
        if (!workspace) {
          workspace = {
            id: `workspace-${workspaces.size + 1}`,
            owner: identity,
            key: `${identity}:${body.idempotencyKey}`,
            files: new Map(),
          };
          workspaces.set(workspace.id, workspace);
        }
        return json(200, { workspaceId: workspace.id });
      }
      if (url.pathname.startsWith('/v1/agents/workspaces/')) {
        const workspace = workspaces.get(url.pathname.split('/').at(-1));
        return workspace?.owner === identity
          ? json(200, {
              id: workspace.id,
              object: 'agent.workspace',
              display_name: workspace.id,
              state: 'ready',
              can_create_session: true,
            })
          : json(404, {});
      }
      // 【補足】ワークスペース内ファイルの一覧（/query）と読み取り。ハーネスはこれで
      // 「エージェントが本当にファイルを書いたか（物理的な効果）」を確認する。
      if (
        url.pathname.startsWith('/api/agent/web-shell/v1/workspaces/files/')
      ) {
        const workspace = workspaces.get(body.workspaceId);
        if (workspace?.owner !== identity) return json(404, {});
        if (url.pathname.endsWith('/query'))
          return json(200, {
            scopeRevision: 'scope-1',
            truncated: false,
            entries: [...workspace.files.keys()].map((file) => ({
              path: file,
              name: file,
            })),
          });
        return workspace.files.has(body.path)
          ? json(200, { text: workspace.files.get(body.path) })
          : json(404, {});
      }
      // 【補足】セッション作成。同じ冪等キーの再送なら既存 ID を 202 で返し、再生ヘッダーを true にする。
      // missingReplay 故障では再生ヘッダーを false のままにして、ハーネスが検出できるかを試す。
      if (url.pathname === '/v1/agents/sessions' && req.method === 'POST') {
        const previous = mutations.get(`${identity}:${mutation}`);
        if (previous) return json(202, { id: previous }, !fault?.missingReplay);
        const session = {
          id: `session-${sessions.size + 1}`,
          owner: identity,
          workspace: workspaces.get(body.workspace.workspace_id),
          events: [],
          actions: [],
          lastExpected: '',
        };
        sessions.set(session.id, session);
        mutations.set(`${identity}:${mutation}`, session.id);
        return json(202, { id: session.id });
      }
      const match = url.pathname.match(
        /^\/v1\/agents\/sessions\/([^/]+)(.*)$/u,
      );
      const session = sessions.get(match?.[1]);
      if (!session || session.owner !== identity) return json(404, {});
      // 【補足】tail は /v1/agents/sessions/<id> より後ろのパス（'/events'・'/actions' など）。
      const tail = match[2];
      const event = (turn, type, data = {}, terminal = false) =>
        session.events.push({
          session_id: session.id,
          turn_id: turn,
          sequence: session.events.length + 1,
          type,
          terminal,
          data,
        });
      // 【補足】event() はセッションのイベント列に連番 sequence 付きで追記する。terminal() は
      // ターン終了イベント（終端）を追加する。duplicateTerminal 故障では終端を 2 回出す。
      const terminal = (turn, type = 'turn.completed') => {
        event(turn, type, {}, true);
        if (fault?.duplicateTerminal) event(turn, type, {}, true);
      };
      if (!tail) return json(200, { id: session.id });
      // 【補足】POST /events: ユーザー入力（新しいターン）またはキャンセルの投入。
      // 偽サーバーは入力テキストの書き出しでシナリオを判別し、本物のエージェントの振る舞いを真似る:
      // - 'Use write_file…' → ファイルを書き、write_file/read_file/edit のツール呼び出しイベントを出して完了
      // - 'Without using tools…' → ツールを使わず前回の内容を答える（会話履歴の保持確認）
      // - それ以外（シェルコマンド実行依頼）→ run_shell_command の権限要求（action）を作り、承認待ちで止まる
      if (tail === '/events' && req.method === 'POST') {
        if (body.type === 'agent.session.cancel') {
          terminal(
            body.turn_id,
            fault?.wrongCancelTerminal ? 'turn.completed' : 'turn.cancelled',
          );
          return json(202, { session_id: session.id, turn_id: body.turn_id });
        }
        const turn = `turn-${++turnCounter}`;
        const text = body.input[0].text;
        if (text.startsWith('Use write_file')) {
          const file = text.match(/create (\S+) containing/u)[1];
          const expected = text.match(
            /contain exactly (\S+) with no newline/u,
          )[1];
          session.lastExpected = expected;
          if (!fault?.missingPhysicalEffect)
            session.workspace.files.set(file, expected);
          for (const name of ['write_file', 'read_file', 'edit'])
            event(turn, 'item.tool_call.updated', {
              name,
              status: 'completed',
            });
          terminal(turn);
        } else if (text.startsWith('Without using tools')) {
          if (fault?.historyUsesTool)
            event(turn, 'item.tool_call.updated', {
              name: 'read_file',
              status: 'completed',
            });
          event(turn, 'item.output_text.delta', { text: session.lastExpected });
          terminal(turn);
        } else {
          const command = text.split('do not retry it: ')[1];
          const action = {
            id: `action-${turn}`,
            kind: 'permission',
            state: 'requested',
            turn_id: turn,
            input_revision: 1,
            policy_revision: 'policy-1',
            tool_name: 'run_shell_command',
            options: [{ id: 'allow' }, { id: 'deny' }],
            input_preview: {
              truncated: false,
              text: JSON.stringify({
                toolName: 'run_shell_command',
                input: {
                  command: fault?.wrongCommand
                    ? 'unrequested-command'
                    : command,
                  is_background: false,
                },
              }),
            },
            command,
          };
          session.actions.push(action);
          event(turn, 'item.tool_call.updated', {
            name: 'run_shell_command',
            status: 'pending',
          });
          if (fault?.effectBeforeApproval)
            session.workspace.files.set(
              command.match(/>> '([^']+)'/u)[1],
              'premature',
            );
        }
        if (fault?.wrongJsonSession)
          session.events[0].session_id = 'foreign-session';
        return json(202, { session_id: session.id, turn_id: turn });
      }
      if (tail === '/actions')
        return json(200, { data: session.actions, has_more: false });
      // 【補足】権限要求への応答（allow/deny）。冪等キーの再送なら同じ operation を再生として返す。
      // input_revision・policy_revision・option_id が要求時と食い違えば 409（古い/不正な決定の拒否）。
      // allow のときだけシェルコマンドの効果（ファイルへの追記）を起こす。'; sleep 60' で終わる
      // コマンドはキャンセル試験用なので、allow 後もターンを終わらせず実行中のままにする。
      if (tail.startsWith('/actions/') && tail.endsWith('/responses')) {
        const stored = mutations.get(`${identity}:${mutation}`);
        if (stored) return json(202, { id: stored, replayed: true }, true);
        const action = session.actions.find(
          (value) => value.id === tail.split('/')[2],
        );
        if (
          !action ||
          body.input_revision !== action.input_revision ||
          body.policy_revision !== action.policy_revision ||
          !action.options.some((option) => option.id === body.option_id)
        )
          return json(409, {});
        action.state = 'decided';
        const operation = `operation-${operations.size + 1}`;
        operations.set(operation, { id: operation, status: 'completed' });
        mutations.set(`${identity}:${mutation}`, operation);
        if (body.option_id === 'allow') {
          const file = action.command.match(/>> '([^']+)'/u)[1];
          const token = action.command.match(/printf '([^']+)\\n'/u)[1] + '\n';
          session.workspace.files.set(
            file,
            token.repeat(fault?.duplicateShellEffect ? 2 : 1),
          );
        }
        if (body.option_id === 'deny' || !action.command.endsWith('; sleep 60'))
          terminal(action.turn_id);
        return json(202, { id: operation });
      }
      if (tail.startsWith('/operations/'))
        return json(200, operations.get(tail.split('/')[2]));
      if (tail === '/close') {
        const id = `operation-${operations.size + 1}`;
        operations.set(id, { id, status: 'completed' });
        return json(202, { id });
      }
      // 【補足】GET /events: イベントの取得。after（または Last-Event-ID ヘッダー）より後の
      // イベントだけを返す。?stream=true なら SSE 形式で送る。streamReaders に読み始め位置を記録し、
      // 「切断後に途中から再開した」ことをテストで確認できるようにする。
      // 各フレームを 7 バイト目で 2 回に分けて write するのは、チャンク境界でフレームが
      // 分断されてもハーネスの SSE パーサーが正しく組み立て直せるかを試すため。
      if (tail === '/events') {
        const after = Number(
          req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0,
        );
        const events = session.events.filter((value) => value.sequence > after);
        if (url.searchParams.get('stream') !== 'true')
          return json(200, { data: events, has_more: false });
        streamReaders.push(after);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': keepalive\r\n\r\n');
        for (const value of events) {
          let data = fault?.wrongSseSession
            ? { ...value, session_id: 'foreign-session' }
            : value;
          if (fault?.wrongSsePayload)
            data = { ...data, data: { changed: true } };
          const frame = `id: ${value.sequence}\r\nevent: ${value.type}\r\ndata: ${JSON.stringify(data)}\r\n\r\n`;
          res.write(frame.slice(0, 7));
          res.write(frame.slice(7));
        }
        return;
      }
      return json(404, {});
    } catch {
      res.writeHead(500);
      res.end('{}');
    }
  });
  // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。listen 完了を Promise で待つ。
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    streamReaders,
    sessions,
    // 【補足】closeAllConnections() で SSE などの開きっぱなし接続を強制切断してから閉じる。
    // これが無いと server.close() が接続終了を待ち続けてテストが終わらない。
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

// 【補足】設定検証のテスト。it.each は表形式の入力ごとに同じテストを繰り返す vitest の機能
// （JUnit の @ParameterizedTest に相当）。%j はテスト名に入力を JSON で埋め込む書式。
// 以下の危険・不正な設定を、HTTP リクエストを送る前に例外で弾けることを確認する:
// - 平文 HTTP の外部ホスト（ループバック以外の http は盗聴の恐れ）
// - URL にユーザー名/パスワードを含む / パスが付いている（オリジンのみ許可）
// - actor が 2 人しかいない / 同じ actor の重複（2 テナント × 2 利用者が組めない）
// - timeoutSeconds が 0（1〜120 の範囲外）
describe('public qualification configuration', () => {
  it.each([
    { baseUrl: 'http://public.example.test' },
    { baseUrl: 'https://user:password@example.test' },
    { baseUrl: 'https://example.test/private' },
    { actors: config.actors.slice(0, 2) },
    { actors: [config.actors[0], config.actors[0], ...config.actors.slice(2)] },
    { timeoutSeconds: 0 },
  ])('rejects unsafe input before making requests %j', (override) =>
    expect(() => validateConfig({ ...config, ...override })).toThrow(),
  );
});

describe('signed external qualification against a real HTTP contract fixture', () => {
  // 【補足】正常系: 仕様どおりに振る舞う偽サーバーに対して全シナリオが通ることを確認する。
  // Java サーバーを起動せずに HTTP 契約レベルでハーネス自身の正しさを確かめるのが狙い。
  // 主な確認点:
  // - status が PUBLIC_SCENARIOS_PASSED で、セッション 8・ワークスペース 4・ターン 11・権限要求 3 件
  // - SSE が 2 回読まれ、2 回目は 0 より後ろ（切断位置）から再開している
  // - 本テストでは実施しない受け入れ項目（配置・障害・スケールイン）は NOT_RUN / false のまま
  // - 途中経過として保存されたレポート（save コールバックで記録）に署名鍵や署名値 'v1=' が
  //   含まれない（秘密情報の漏えい防止）、かつ RUNNING 状態で途中保存されている
  it('checks owned effects, replay, original decisions, cancellation and SSE resume without starting Java', async () => {
    const backend = await fixture();
    const reports = [];
    try {
      const report = await qualify(
        { ...config, baseUrl: backend.url },
        key,
        async (value) => reports.push(structuredClone(value)),
      );
      expect(report.status, JSON.stringify(report)).toBe(
        'PUBLIC_SCENARIOS_PASSED',
      );
      expect(report.sessions).toHaveLength(8);
      expect(report.workspaces).toHaveLength(4);
      expect(report.turns).toHaveLength(11);
      expect(report.actions).toHaveLength(3);
      expect(
        report.operations.every(
          (operation) => operation.status === 'completed',
        ),
      ).toBe(true);
      expect(report.eventCursors[0].resumedThroughSequence).toBeGreaterThan(
        report.eventCursors[0].disconnectedAtSequence,
      );
      expect(
        report.effects.some((effect) => effect.sha256 && effect.byteLength > 0),
      ).toBe(true);
      expect(backend.streamReaders).toHaveLength(2);
      expect(backend.streamReaders[0]).toBe(0);
      expect(backend.streamReaders[1]).toBeGreaterThan(0);
      expect(report.placementAcceptance).toBe('NOT_RUN');
      expect(report.faultAcceptance).toBe('NOT_RUN');
      expect(report.scaleInEnabled).toBe(false);
      expect(JSON.stringify(reports)).not.toContain(key);
      expect(JSON.stringify(reports)).not.toContain('v1=');
      expect(
        reports.some(
          (value) => value.sessions.length > 0 && value.status === 'RUNNING',
        ),
      ).toBe(true);
    } finally {
      await backend.close();
    }
  });

  // 【補足】異常系: 故障を 1 つずつ注入し、ハーネスが該当ステージで FAILED を返すこと
  // （おかしな応答を「合格」と見なさない＝fail closed）を確認する。
  // 失敗しても、それまでに作成されたセッション ID はレポートに残す（後片付け・調査のため）。
  // 各故障の意味:
  // - missingReplay: 冪等キー再送時に再生ヘッダーが付かない
  // - missingPhysicalEffect: ツール成功を報告するのに実ファイルが書かれていない
  // - duplicateTerminal: ターン終了イベントが重複
  // - wrongJsonSession: イベントの session_id が他セッションのもの
  // - wrongCommand: 権限要求に出てくるコマンドが依頼したものと違う
  // - effectBeforeApproval: 承認前にシェルの効果が発生している
  // - duplicateShellEffect: 1 回の承認でコマンドが 2 回実行された
  // - wrongSseSession / wrongSsePayload: SSE の内容が JSON API の内容と食い違う
  // - historyUsesTool: 履歴を答えるだけのターンでツールを使っている
  // - wrongCancelTerminal: キャンセルしたのに終端が turn.cancelled でない
  it.each([
    ['missingReplay', 'public admission'],
    ['missingPhysicalEffect', 'physical file effects'],
    ['duplicateTerminal', 'physical file effects'],
    ['wrongJsonSession', 'physical file effects'],
    ['wrongCommand', 'shell allow'],
    ['effectBeforeApproval', 'shell allow'],
    ['duplicateShellEffect', 'shell allow'],
    ['wrongSseSession', 'SSE disconnect and resume'],
    ['wrongSsePayload', 'SSE disconnect and resume'],
    ['historyUsesTool', 'physical file effects'],
    ['wrongCancelTerminal', 'foreground cancellation'],
  ])('fails closed for %s and retains admitted IDs', async (fault, stage) => {
    const backend = await fixture({ [fault]: true });
    try {
      const report = await qualify(
        { ...config, baseUrl: backend.url },
        key,
        async () => {},
      );
      expect(report.status).toBe('FAILED');
      expect(report.failedStage).toBe(stage);
      expect(report.sessions.length).toBeGreaterThan(0);
      expect(report.faultAcceptance).toBe('NOT_RUN');
      expect(JSON.stringify(report)).not.toContain(key);
    } finally {
      await backend.close();
    }
  });
});

// 【補足】readSse() 単体のテスト。SSE はテキストの行プロトコルで、フレームは空行で区切られ、
// "id:" 行と "data:" 行（複数行に分かれうる）を持つ。
describe('bounded SSE parsing', () => {
  // 【補足】1 バイトずつ届くストリームで、マルチバイト文字（'中文' は UTF-8 で各 3 バイト）が
  // 途中で切れても文字化けしないこと、複数行の data: を改行で連結して JSON に戻せること、
  // keepalive コメント行（': keepalive'）を無視すること、stop 条件成立後にリーダーを
  // cancel してストリームを解放すること（接続を開きっぱなしにしない）を確認する。
  it('handles byte-split UTF-8 and multiline data, then cancels its reader', async () => {
    const event = {
      session_id: 'session-1',
      sequence: 2,
      data: { text: '中文' },
    };
    const json = JSON.stringify(event, null, 2)
      .split('\n')
      .map((line) => `data: ${line}`)
      .join('\r\n');
    const bytes = Buffer.from(`: keepalive\r\n\r\nid: 2\r\n${json}\r\n\r\n`);
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(body, {
      headers: { 'content-type': 'text/event-stream;charset=utf-8' },
    });
    expect(await readSse(response, 'session-1', 1, () => true)).toEqual([
      event,
    ]);
    expect(cancelled).toBe(true);
  });

  // 【補足】受け取ったイベントの身元が不正なら例外にすることを確認する（after=1 で呼ぶ）:
  // - id 1 / sequence 1: after 以下の古い（stale）イベント
  // - session_id が 'foreign': 別セッションのイベント混入
  // - id 3 なのに sequence 2: id と本文の sequence が一致しない
  it.each([
    ['1', { session_id: 'session-1', sequence: 1 }],
    ['2', { session_id: 'foreign', sequence: 2 }],
    ['3', { session_id: 'session-1', sequence: 2 }],
  ])(
    'refuses stale, foreign or inconsistent event identity',
    async (id, event) => {
      const response = new Response(
        `id: ${id}\ndata: ${JSON.stringify(event)}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      );
      await expect(
        readSse(response, 'session-1', 1, () => true),
      ).rejects.toThrow();
    },
  );
});
