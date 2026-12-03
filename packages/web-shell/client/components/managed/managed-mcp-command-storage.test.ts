// @vitest-environment jsdom
import { beforeEach, expect, it } from 'vitest';
import {
  restoreManagedMcpCommand,
  saveManagedMcpCommand,
  type ManagedMcpCommandAttempt,
  type ManagedMcpCommandTarget,
} from './managed-mcp-command-storage';

// 【補足】このファイルの役割: MCP サーバー管理コマンドの「送信中の試行（attempt）」を sessionStorage に
// 保存・復元する managed-mcp-command-storage.ts（use-managed-mcp-management.ts から利用）を検証する。
// リロードを挟んでも同じ requestId / idempotencyKey で結果を照会できるようにするための仕組みで、
// 保存データは改ざん・取り違えの可能性があるものとして厳密に検証してから復元する必要がある。

// 【補足】保存先を決めるタプル [プロバイダーキー, 操作者スコープ, clientId, workspaceId, sessionId]。
const target: ManagedMcpCommandTarget = [
  'https://product.example:managed:tenant:actor',
  'tenant:actor',
  'client',
  'workspace',
  'session',
];
// 【補足】正常な試行の例: docs サーバーを edit するコマンド（公開済み定義の pin 付き）と識別子群。
const attempt: ManagedMcpCommandAttempt = {
  command: {
    action: 'edit',
    serverId: 'docs',
    expectedRevision: 3,
    server: {
      serverId: 'docs',
      serverRevision: 7,
      definitionDigest: 'a'.repeat(64),
    },
  },
  requestId: 'original-request',
  idempotencyKey: 'original-command',
  operationId: '00000000-0000-4000-8000-000000000001',
};

// 【補足】各テストを空の sessionStorage から始める。
beforeEach(() => sessionStorage.clear());

// 【補足】保存キーに target の JSON が含まれ、値は { target, attempt } だけであること、
// 復元できること、そして attempt に undefined を渡す（＝結果確認済み）と削除されることを検証する。
it('saves only the exact command identity in this tab and removes it after confirmation', () => {
  saveManagedMcpCommand(target, attempt);
  const key = sessionStorage.key(0)!;
  expect(key).toContain(JSON.stringify(target));
  expect(JSON.parse(sessionStorage.getItem(key)!)).toEqual({ target, attempt });
  expect(restoreManagedMcpCommand(target)).toEqual(attempt);
  saveManagedMcpCommand(target, undefined);
  expect(restoreManagedMcpCommand(target)).toBeUndefined();
});

// 【補足】target の 5 要素のどれか 1 つでも違えば復元されないことを検証する（パラメーター化テスト）。
// さらに、保存値を別 target のキーへコピーする（＝キーと中身の target が食い違う）細工をしても
// 復元されず、その不正なエントリが削除されることを確認する。
it.each([0, 1, 2, 3, 4])('isolates the saved target field %i', (index) => {
  saveManagedMcpCommand(target, attempt);
  const changed: [string, string, string, string, string] = [...target];
  changed[index] += '-other';
  expect(restoreManagedMcpCommand(changed)).toBeUndefined();
  const originalKey = sessionStorage.key(0)!;
  const copiedKey = originalKey.replace(
    JSON.stringify(target),
    JSON.stringify(changed),
  );
  sessionStorage.setItem(copiedKey, sessionStorage.getItem(originalKey)!);
  expect(restoreManagedMcpCommand(changed)).toBeUndefined();
  expect(sessionStorage.getItem(copiedKey)).toBeNull();
});

// 【補足】閉じたスキーマ（closed schema: 未知のキーを許さない）と値の検証を確認する。
// 余分なキー（env）・不正な operationId / 空の idempotencyKey / 129 文字の requestId・未知の action・
// 負や小数や上限値の expectedRevision・不正な serverId・pin の欠落や不一致・pin への余分なキー・
// pin を持つべきでない restart に pin が付いている場合、のどれも復元せず、エントリを削除する。
// `%#` はテストケースの通し番号に置き換わる。
it.each([
  { ...attempt, env: { SECRET: 'unexpected' } },
  { ...attempt, operationId: 'not-an-operation' },
  { ...attempt, idempotencyKey: '' },
  { ...attempt, requestId: 'x'.repeat(129) },
  { ...attempt, command: { ...attempt.command, action: ['edit'] } },
  { ...attempt, command: { ...attempt.command, action: 'unknown' } },
  { ...attempt, command: { ...attempt.command, expectedRevision: -1 } },
  { ...attempt, command: { ...attempt.command, expectedRevision: 1.5 } },
  {
    ...attempt,
    command: { ...attempt.command, expectedRevision: Number.MAX_SAFE_INTEGER },
  },
  { ...attempt, command: { ...attempt.command, serverId: 'invalid server' } },
  { ...attempt, command: { ...attempt.command, server: undefined } },
  {
    ...attempt,
    command: {
      ...attempt.command,
      server: { ...attempt.command.server, serverId: 'other' },
    },
  },
  {
    ...attempt,
    command: {
      ...attempt.command,
      server: { ...attempt.command.server, serverRevision: 0 },
    },
  },
  {
    ...attempt,
    command: {
      ...attempt.command,
      server: { ...attempt.command.server, definitionDigest: 'not-a-digest' },
    },
  },
  {
    ...attempt,
    command: {
      ...attempt.command,
      server: { ...attempt.command.server, command: 'arbitrary-recipe' },
    },
  },
  { ...attempt, command: { ...attempt.command, action: 'restart' } },
])('rejects closed-schema or invalid persisted commands %#', (invalid) => {
  saveManagedMcpCommand(target, attempt);
  const key = sessionStorage.key(0)!;
  sessionStorage.setItem(key, JSON.stringify({ target, attempt: invalid }));
  expect(restoreManagedMcpCommand(target)).toBeUndefined();
  expect(sessionStorage.getItem(key)).toBeNull();
});

// 【補足】JSON として壊れた値や、外側の封筒（envelope: { target, attempt }）に余分なキーがある値からは
// コマンドを復元しない（例外も投げない）ことを検証する。
it('rejects an invalid envelope or broken JSON without making a command', () => {
  saveManagedMcpCommand(target, attempt);
  const key = sessionStorage.key(0)!;
  for (const raw of [
    '{',
    JSON.stringify({ target, attempt, credentials: 'unexpected' }),
  ]) {
    sessionStorage.setItem(key, raw);
    expect(restoreManagedMcpCommand(target)).toBeUndefined();
  }
});
