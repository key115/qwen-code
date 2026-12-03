/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { HostedTextDeltaStream } from './hosted-text-deltas.js';

// 【補足】このファイルの役割: hosted-text-deltas.ts の HostedTextDeltaStream のテスト。
// このクラスは、モデルがストリーミングで返すテキスト差分（delta）を、その都度セッションの
// ジャーナルへ `message.delta` イベントとしてコミットする（クライアントが逐次表示でき、
// プロセスが落ちても公開済み部分が残る）。やり直し時は `message.retracted` で撤回する。
// 実物のセッション（JSONL ジャーナル）を一時ディレクトリに作り、コミットされたイベントを直接読んで、
// 分割（3072 バイト上限）・文字化けしない分割・ID の割り当て・撤回の記録を検証する。

const SESSION_ID = '22222222-2222-4222-8222-222222222222';

// 【補足】一時ディレクトリに新規のマネージドセッションを作るヘルパー。ジャーナルは
// `<root>/<SESSION_ID>.jsonl` に書かれ、テストによってはこのファイルを直接読んで検証する。
// requireNew: true で、既存セッションを誤って開かないようにしている。
async function openSession(root: string) {
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };
  const resourceStore = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  return openManagedSession({
    runtimeBaseDir: root,
    transcriptPath: '',
    sessionId: SESSION_ID,
    sessionKey,
    cwd: root,
    version: 'hosted-harness/1',
    workerId: 'boot-1',
    activationLeaseDurationMs: 60_000,
    journalStore: new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: root,
      sessionId: SESSION_ID,
      transcriptPath: path.join(root, `${SESSION_ID}.jsonl`),
    }),
    resourceStore,
    create: {
      definitionRef: await resourceStore.publish(
        'managed-definition',
        Buffer.from(
          JSON.stringify({ engine: 'managed', sessionId: SESSION_ID }),
        ),
      ),
      rootSnapshotRef: await resourceStore.publish(
        'managed-root',
        Buffer.from(JSON.stringify({ cwd: root })),
      ),
      createdBy: 'hosted-harness',
    },
    requireNew: true,
  });
}

describe('HostedTextDeltaStream', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'hosted-deltas-test-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】delta 1 回ごとに 1 イベントがコミットされ、すべて同じ messageId・turnId を持ち、
  // 現在のアクティベーション（セッションの実行権を持つ実体）に紐づく（subject.type = 'activation'）こと。
  // takeMessageId() は ID を 1 回だけ取り出し、取り出した後は undefined（次のメッセージ用にリセット）。
  it('commits every chunk as an activation-scoped message.delta event', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.delta('Hello, ');
      await stream.delta('world');
      const messageId = stream.takeMessageId();
      expect(messageId).toBeDefined();
      expect(stream.takeMessageId()).toBeUndefined();
      const events = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(events).toHaveLength(2);
      expect(events.map((event) => event.payload['text'])).toEqual([
        'Hello, ',
        'world',
      ]);
      for (const event of events) {
        expect(event.payload['messageId']).toBe(messageId);
        expect(event.payload['turnId']).toBe('turn-1');
        expect(event.subject?.type).toBe('activation');
        expect(
          event.subject?.type === 'activation'
            ? event.subject.activationId
            : undefined,
        ).toBe(session.activation.activationId);
      }
    } finally {
      await session.close();
    }
  });

  // 【補足】ジャーナルのテキスト上限（3072 バイト）を超える delta は複数イベントに分割され、
  // 連結すると元の文字列に戻ること。
  it('splits chunks beyond the journal text limit', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.delta('x'.repeat(3072 + 100));
      const events = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(events).toHaveLength(2);
      expect(
        Buffer.byteLength(String(events[0]!.payload['text']), 'utf8'),
      ).toBeLessThanOrEqual(3072);
      expect(
        events.map((event) => event.payload['text']).join(''),
      ).toHaveLength(3072 + 100);
    } finally {
      await session.close();
    }
  });

  // 【補足】上限は文字数でなく UTF-8 のバイト数。'好'（3 バイト）2000 個 = 6000 バイトでも、
  // 各チャンクが 3072 バイト以下で、連結すると正確に元に戻ること。
  it('splits multi-byte chunks within the byte cap and rejoins exactly', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      const input = '好'.repeat(2000);
      await stream.delta(input);
      const events = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(events.length).toBeGreaterThan(1);
      for (const event of events) {
        expect(
          Buffer.byteLength(String(event.payload['text']), 'utf8'),
        ).toBeLessThanOrEqual(3072);
      }
      expect(events.map((event) => event.payload['text']).join('')).toBe(input);
    } finally {
      await session.close();
    }
  });

  // 【補足】改行・タブ・CRLF などの制御文字も加工せずそのまま保存すること。
  it('commits model text with newlines and tabs verbatim', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.delta('line one\nline two');
      await stream.delta('\tindented\r\n');
      const events = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(events.map((event) => event.payload['text']).join('')).toBe(
        'line one\nline two\tindented\r\n',
      );
    } finally {
      await session.close();
    }
  });

  // 【補足】takeMessageId() でメッセージを区切ると、次の delta には新しい messageId が付くこと。
  it('assigns a fresh messageId per model message', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.delta('first');
      const first = stream.takeMessageId();
      await stream.delta('second');
      const second = stream.takeMessageId();
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(first).not.toBe(second);
      const ids = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta')
        .map((event) => event.payload['messageId']);
      expect(ids).toEqual([first, second]);
    } finally {
      await session.close();
    }
  });

  // 【補足】turnId が長い場合（ウェイク回復用の 'wake-recovery:' + 64 文字など）でも、ジャーナルの
  // コマンド ID（'assistant-' で始まる）は 128 文字以内に収め（ハッシュ等で短縮）、かつ互いに重複しない
  // こと。messageId 自体は変えない。delta 2 回 + retractOriginal 1 回で 3 つのコマンド ID になる。
  it('bounds wake command identities without changing message identities', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(
        session,
        `wake-recovery:${'a'.repeat(64)}`,
      );
      await stream.delta('first');
      const first = stream.takeMessageId();
      await stream.delta('second');
      const second = stream.takeMessageId();
      const deltas = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(deltas).toHaveLength(2);
      expect(deltas.map((event) => event.payload['messageId'])).toEqual([
        first,
        second,
      ]);
      await stream.retractOriginal(first!, {
        sourceBootId: 'boot-1',
        sourceEventEpoch: 'epoch-1',
        sourceActivation: session.activation,
      });
      const commands = (
        await readFile(path.join(root, `${SESSION_ID}.jsonl`), 'utf8')
      )
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as { managedSession?: Record<string, unknown> },
        )
        .map((record) => record.managedSession?.['commandId'])
        .filter(
          (id): id is string =>
            typeof id === 'string' && id.startsWith('assistant-'),
        );
      expect(commands).toHaveLength(3);
      expect(commands.every((id) => id.length <= 128)).toBe(true);
      expect(new Set(commands).size).toBe(3);
    } finally {
      await session.close();
    }
  });

  // 【補足】retract() は公開済み delta を撤回する `message.retracted` イベントを、最初の delta の
  // シーケンス番号（fromSequence）付きで追記する。撤回後の再生成は新しい messageId で公開されること
  // （撤回済みの ID と混ざらないように）。
  it('journals a retraction keyed by the first delta sequence and resets', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.delta('orphaned ');
      await stream.delta('prefix');
      const deltas = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(deltas).toHaveLength(2);

      await stream.retract();

      const retractions = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.retracted');
      expect(retractions).toHaveLength(1);
      expect(retractions[0]!.payload['messageId']).toBe(
        deltas[0]!.payload['messageId'],
      );
      expect(retractions[0]!.payload['turnId']).toBe('turn-1');
      expect(retractions[0]!.payload['fromSequence']).toBe(deltas[0]!.sequence);
      expect(retractions[0]!.sequence).toBeGreaterThan(deltas[1]!.sequence);
      expect(retractions[0]!.subject?.type).toBe('activation');

      // The replay publishes under a fresh identity.
      // やり直し（再生）は新しい ID で公開される。
      await stream.delta('recovered');
      const recoveredId = stream.takeMessageId();
      expect(recoveredId).toBeDefined();
      expect(recoveredId).not.toBe(deltas[0]!.payload['messageId']);
    } finally {
      await session.close();
    }
  });

  // 【補足】何も公開していなければ撤回イベントも書かない（空の撤回でジャーナルを汚さない）。
  it('retracts nothing when nothing was published', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      await stream.retract();
      const retractions = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.retracted');
      expect(retractions).toHaveLength(0);
    } finally {
      await session.close();
    }
  });
});

describe('HostedTextDeltaStream surrogate safety', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'hosted-deltas-test-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】JavaScript の文字列は UTF-16 なので、絵文字 '😀' は 2 つのコード単位
  // （上位サロゲート 0xD800–0xDBFF + 下位サロゲート 0xDC00–0xDFFF）で表される。
  // 'a' を 3069 個置いて、ちょうど分割位置に絵文字が来るようにし、チャンクの末尾が上位サロゲート、
  // 先頭が下位サロゲートにならない（ペアを分断しない）ことを確認する。分断すると各チャンク単体が
  // 不正な文字列になり、表示側で文字化けする。
  it('never splits a surrogate pair across durable chunks', async () => {
    const session = await openSession(root);
    try {
      const stream = new HostedTextDeltaStream(session, 'turn-1');
      const input = 'a'.repeat(3069) + '😀' + 'b'.repeat(4000);
      await stream.delta(input);
      const events = session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'message.delta');
      expect(events.length).toBeGreaterThan(1);
      for (const event of events) {
        const text = event.payload['text'] as string;
        expect(
          text.charCodeAt(text.length - 1) >= 0xd800 &&
            text.charCodeAt(text.length - 1) <= 0xdbff,
        ).toBe(false);
        expect(
          text.charCodeAt(0) >= 0xdc00 && text.charCodeAt(0) <= 0xdfff,
        ).toBe(false);
      }
      expect(events.map((event) => event.payload['text']).join('')).toBe(input);
    } finally {
      await session.close();
    }
  });
});
