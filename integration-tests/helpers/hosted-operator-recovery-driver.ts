/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「オペレーター復旧（operator recovery）」の統合テスト用ドライバースクリプト。
// シェルツールの実行中にワーカー（ランタイム）が失われ、出力の捕捉が partial（producer_lost）になったワークスペースは
// recovery-blocked（復旧待ちで隔離＝fence）状態になる。保守担当者（オペレーター）が保守 CLI で prepare → complete を
// 行うと隔離が解除され、新しいセッションで再び使えるようになることを検証する。
// - Java 側 HostedWorkspaceToolTurnIT.operatorRecoveryReleasesOnlyTheOriginalQuiescentShellOnMySql() が
//   runDriver(["compound","detached","independent"], "operator-recovery") で起動する。
// - statusGateUrl の `/operator-recovery/<sessionId>/<phase>` は Java 側 HostedOperatorRecoveryProbe が提供し、
//   実際の保守 CLI（inspect / prepare / complete）の実行とワーカー強制終了・DB 状態の検証を行う。
// - シナリオ: compound（シェルがバックグラウンドで sleep を残す）、detached（setsid で親から切り離された
//   「逃げた書き込みプロセス」を起動する）、independent（無関係な健全ワークスペース。隔離されないことの対照群）。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';

const config = JSON.parse(await readFile(process.argv[2], 'utf8')) as {
  tenantId: string;
  storeUrl: string;
  brokerUrl: string;
  statusGateUrl: string;
  sessions: Array<{
    sessionId: string;
    secondarySessionId: string;
    workspaceId: string;
    directory: string;
    toolProfile: string;
    fault: string;
  }>;
};
// 【補足】current: 現在処理中のセッション。modelCalls: 偽モデルの呼び出し回数（復旧で推論が再実行されないことの確認用）。
// replacement: 復旧後に新しいセッションで動作確認しているフェーズかどうか。
let current = config.sessions[0];
let modelCalls = 0;
let replacement = false;
// 【補足】偽モデルの応答方針:
// - 最後の user メッセージ以降に tool 結果があれば、ツール実行は終わったのでテキストで締める。
// - 復旧後フェーズまたは independent: write_file で 'available' を書かせる（ワークスペースが使えることの証明）。
// - compound / detached: once.txt に 1 文字追記してから、バックグラウンドに sleep 20 を残すシェルコマンドを返す。
//   detached ではさらに setsid で切り離した無限書き込みループ（escaped.txt）を起動する。
//   once.txt が最後まで 'x' 1 文字のままであることで「シェルが再実行（replay）されていない」ことを確認する。
const model = await startFakeOpenAIServer(({ body }) => {
  modelCalls++;
  const messages = body['messages'] as Array<{
    role: string;
    content: unknown;
  }>;
  const last = messages.findLastIndex((message) => message.role === 'user');
  if (messages.slice(last + 1).some((message) => message.role === 'tool'))
    return { content: 'RECOVERY_CONTROL_DONE' };
  if (replacement || current.fault === 'independent')
    return {
      toolCalls: [
        fakeToolCall('write_file', {
          file_path: replacement ? 'replacement.txt' : 'control.txt',
          content: 'available',
        }),
      ],
    };
  const escaped =
    current.fault === 'detached'
      ? "setsid sh -c 'echo $$ > escaped.pid; while :; do printf x >> escaped.txt; sleep 0.1; done' >/dev/null 2>&1 & "
      : '';
  return {
    toolCalls: [
      fakeToolCall(
        'run_shell_command',
        {
          command: `printf x >> once.txt; ${escaped}cd . && sleep 20 >/dev/null 2>&1 & echo ok`,
        },
        'partial-shell',
      ),
    ],
  };
});
// 【補足】json(): body が無ければ GET、あれば POST で CLI の HTTP API を呼び、期待ステータスを assert して JSON を返す。
const cli = new HostedHarnessProcess();
let clientId = '';
async function json(route: string, body?: unknown, expected = 200) {
  const response = await cli.request(route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...cli.headers(clientId), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text);
  return text ? JSON.parse(text) : undefined;
}
// 【補足】Java 側の検証サーバーに復旧フェーズ（'prepare' または 'complete'）の実施を依頼する。
// prepare: 実行記録を検査して復旧を準備し、ワーカーを強制終了しても占有（hold）が保たれることを確認する。
// complete: 残存プロセスを止めて証跡ファイルを書き、復旧を完了させてバインディングが解放されることを確認する。
async function probe(phase: string) {
  const response = await fetch(
    new URL(
      `/operator-recovery/${current.sessionId}/${phase}`,
      config.statusGateUrl,
    ),
    {
      method: 'POST',
      signal: AbortSignal.timeout(90_000),
    },
  );
  const text = await response.text();
  assert.equal(response.status, 200, text);
  console.log(`OPERATOR_RECOVERY ${current.fault} ${phase} ${text}`);
}
try {
  await cli.start(model.baseUrl, {
    extraArgs: [
      '--managed-runtime-broker-url',
      config.brokerUrl,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  // The independent Workspace remains usable while both damaged Workspaces are fenced.
  // 損傷した 2 つのワークスペースが隔離（fence）されている間も、独立したワークスペースは使用可能なままである。
  // 【補足】フェーズ 1: 各セッションで 1 ターン実行し、compound/detached は recoveryBlocked=true（once.txt は 'x'）、
  // independent は recoveryBlocked=false（control.txt が書けた）になることを確認する。損傷側は prepare まで進める。
  for (const session of config.sessions) {
    current = session;
    const created = await json('/session', {
      sessionId: session.sessionId,
      sessionScope: 'thread',
      toolProfile: session.toolProfile,
      managedSessionStore: {
        baseUrl: config.storeUrl,
        tenantId: config.tenantId,
        workspaceId: session.workspaceId,
        writerId: cli.bootId,
        leaseDurationMs: 60_000,
      },
    });
    clientId = created.clientId;
    const blocks = [{ type: 'text', text: `RECOVERY_${session.fault}` }];
    await json(
      `/session/${session.sessionId}/prompt`,
      {
        promptId: randomUUID(),
        prompt: blocks,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(blocks)).digest('hex')}`,
      },
      202,
    );
    await waitUntil(
      async () =>
        !(await json(`/session/${session.sessionId}/status`)).hasActivePrompt,
      60_000,
    );
    const status = await json(`/session/${session.sessionId}/status`);
    assert.equal(
      status.recoveryBlocked,
      session.fault !== 'independent',
      cli.output,
    );
    if (session.fault === 'independent') {
      assert.equal(
        await readFile(path.join(session.directory, 'control.txt'), 'utf8'),
        'available',
      );
    } else {
      assert.equal(
        await readFile(path.join(session.directory, 'once.txt'), 'utf8'),
        'x',
      );
      await probe('prepare');
    }
  }
  // 【補足】フェーズ 2: 損傷した 2 セッション（config.sessions の先頭 2 件）の復旧を complete させる。
  // 復旧の前後でモデル呼び出し回数が変わらず、once.txt も 'x' のままであること（推論もシェルも再実行されない）を確認する。
  const callsBeforeRecovery = modelCalls;
  for (const session of config.sessions.slice(0, 2)) {
    current = session;
    await probe('complete');
    assert.equal(
      await readFile(path.join(session.directory, 'once.txt'), 'utf8'),
      'x',
    );
  }
  assert.equal(
    modelCalls,
    callsBeforeRecovery,
    'Operator recovery must never replay inference or Shell',
  );
  // 【補足】フェーズ 3: 同じワークスペースに新しいセッション（secondarySessionId）を作り、隔離が解除されて
  // 通常どおりファイル書き込みができること（replacement.txt）を確認する。
  replacement = true;
  for (const session of config.sessions.slice(0, 2)) {
    current = session;
    const created = await json('/session', {
      sessionId: session.secondarySessionId,
      sessionScope: 'thread',
      toolProfile: session.toolProfile,
      managedSessionStore: {
        baseUrl: config.storeUrl,
        tenantId: config.tenantId,
        workspaceId: session.workspaceId,
        writerId: cli.bootId,
        leaseDurationMs: 60_000,
      },
    });
    clientId = created.clientId;
    const blocks = [{ type: 'text', text: 'RECOVERY_NEW_SESSION' }];
    await json(
      `/session/${session.secondarySessionId}/prompt`,
      {
        promptId: randomUUID(),
        prompt: blocks,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(blocks)).digest('hex')}`,
      },
      202,
    );
    await waitUntil(
      async () =>
        !(await json(`/session/${session.secondarySessionId}/status`))
          .hasActivePrompt,
      60_000,
    );
    assert.equal(
      (await json(`/session/${session.secondarySessionId}/status`))
        .recoveryBlocked,
      false,
    );
    assert.equal(
      await readFile(path.join(session.directory, 'replacement.txt'), 'utf8'),
      'available',
    );
    assert.equal(
      await readFile(path.join(session.directory, 'once.txt'), 'utf8'),
      'x',
    );
  }
  console.log('HOSTED_OPERATOR_RECOVERY_OK');
} finally {
  await cli.close();
  await model.close();
}
