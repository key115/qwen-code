/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーがプロンプトに添付した「リソースリンク」（ACP の resource_link
// コンテンツブロック。ファイルや URL への参照で、本体ではなく URI とメタデータだけを持つ）が、
// daemon の UI 層で正しく扱われることを検証する。対象は次の処理の流れ:
//   1. normalizeDaemonEvent（src/daemon/ui/normalizer.ts）: daemon の生イベント（session_update）を
//      UI 用イベント 'user.resource_link.delta' に正規化する。
//   2. reduceDaemonTranscriptEvents / createDaemonTranscriptStore（src/daemon/ui/transcript.ts, store.ts）:
//      UI イベントを会話履歴（transcript）のブロック列に畳み込む（reducer）。メモリ上限（retainedBytes）の勘定も行う。
//   3. daemonUiEventToTerminalText / transcriptBlockToTerminalText: 端末表示用のテキストに変換（'[file: 名前]'）。
//   4. projectChatRecordsToDaemonTranscript（src/daemon/transcript.ts）: 保存済みの会話記録から transcript を復元する。
import { describe, expect, it } from 'vitest';
import type { DaemonEvent } from '../../src/daemon/types.js';
import {
  createDaemonTranscriptState,
  estimateDaemonTranscriptBlockBytes,
  reduceDaemonTranscriptEvents,
} from '../../src/daemon/ui/transcript.js';
import { normalizeDaemonEvent } from '../../src/daemon/ui/normalizer.js';
import { createDaemonTranscriptStore } from '../../src/daemon/ui/store.js';
import {
  daemonUiEventToTerminalText,
  transcriptBlockToTerminalText,
} from '../../src/daemon/ui/terminal.js';
import { projectChatRecordsToDaemonTranscript } from '../../src/daemon/transcript.js';
import type {
  DaemonResourceLink,
  DaemonUiUserResourceLinkEvent,
} from '../../src/daemon/index.js';

// 【補足】テスト用ヘルパー: ACP のメタデータを全項目埋めたリソースリンクを作る（URI だけ差し替え可能）。
function link(uri = 'transit://attachment-1'): DaemonResourceLink {
  return {
    type: 'resource_link',
    uri,
    name: 'report.pdf',
    mimeType: 'application/pdf',
    size: 123,
    description: 'Quarterly results',
    title: 'Quarterly report',
    annotations: {
      audience: ['user', 'assistant'],
      lastModified: '2026-09-17T00:00:00Z',
      priority: 0.5,
      _meta: { labels: ['report'] },
    },
    _meta: { owner: { label: 'attachments' } },
  };
}

// 【補足】テスト用ヘルパー: 正規化済みの UI イベント 'user.resource_link.delta' を作る。
// identity で promptId / sourceRecordIds などの識別情報を上書きできる。
function linkEvent(
  resourceLink: DaemonResourceLink = link(),
  identity: Partial<DaemonUiUserResourceLinkEvent> = {},
): DaemonUiUserResourceLinkEvent {
  return { type: 'user.resource_link.delta', resourceLink, ...identity };
}

// 【補足】テスト用ヘルパー: daemon が SSE で送ってくる生イベント（ユーザーメッセージの断片
// user_message_chunk を含む session_update）を作る。content にリソースリンク等を入れる。
function frame(content: unknown): DaemonEvent {
  return {
    v: 1,
    id: 10,
    type: 'session_update',
    promptId: 'prompt-1',
    originatorClientId: 'client-1',
    data: {
      update: {
        sessionUpdate: 'user_message_chunk',
        content,
        _meta: { source: 'user', routing: 'update-only' },
      },
    },
  };
}

describe('daemon user resource links', () => {
  it.each([
    'transit://attachment-1',
    'https://example.com/report.pdf',
    'file:///tmp/report.pdf',
  ])('normalizes the original URI and all ACP metadata: %s', (uri) => {
    // 【補足】独自スキーム・https・file のどの URI でも書き換えずに保持し、ACP のメタデータを欠落させないこと。
    // また、ネイティブ添付用の attachmentId や生の data を UI イベントに持ち込まないことを確認する。
    const resourceLink = link(uri);
    const [event] = normalizeDaemonEvent(frame(resourceLink));
    expect(event).toEqual({
      type: 'user.resource_link.delta',
      eventId: 10,
      promptId: 'prompt-1',
      originatorClientId: 'client-1',
      resourceLink,
      meta: { source: 'user', routing: 'update-only' },
    });
    expect(event).not.toHaveProperty('attachmentId');
    expect(event).not.toHaveProperty('data');
    expect(daemonUiEventToTerminalText(event!)).toBe('[file: report.pdf]');
  });

  // 【補足】ACP では null を明示的に許すフィールドがあるため、null を undefined に変えたり捨てたりしないこと。
  // また suppressOwnUserEcho: 自分（client-1）が送ったユーザー入力のエコーは、既にローカル表示済みなので
  // 二重表示しないよう取り除かれる（空配列になる）ことを確認する。
  it('preserves null ACP fields and applies own-echo suppression', () => {
    const resourceLink: DaemonResourceLink = {
      type: 'resource_link',
      uri: 'transit://attachment-1',
      name: 'report.pdf',
      mimeType: null,
      size: null,
      description: null,
      title: null,
      annotations: null,
      _meta: null,
    };
    expect(normalizeDaemonEvent(frame(resourceLink))[0]).toMatchObject({
      resourceLink,
    });
    expect(
      normalizeDaemonEvent(frame(resourceLink), {
        suppressOwnUserEcho: true,
        clientId: 'client-1',
      }),
    ).toEqual([]);
  });

  // 【補足】attachmentId を持つネイティブ添付（type: 'resource'）は resource_link 扱いにせず、
  // 従来どおり 'user.file.delta' イベントになること（既存経路を壊していないこと）。
  it('keeps native attachment references on their existing file event path', () => {
    expect(
      normalizeDaemonEvent(
        frame({
          type: 'resource',
          attachmentId: 'native-attachment',
          mimeType: 'application/pdf',
        }),
      )[0],
    ).toMatchObject({
      type: 'user.file.delta',
      attachmentId: 'native-attachment',
      name: 'native-attachment',
    });
  });

  // 【補足】リプレイ（保存済み記録の再送）では promptId が外側のエンベロープに無く、_meta 側に入っている。
  // その場合は _meta から promptId・記録 ID を復元し、エンベロープに promptId があればそちらを優先することを確認する。
  it('restores persisted prompt identity and preserves envelope precedence', () => {
    const event = frame(link());
    event.data = {
      update: {
        sessionUpdate: 'user_message_chunk',
        content: link(),
        _meta: {
          promptId: 'persisted-prompt',
          qwenTranscript: {
            sourceRecordIds: ['user-record'],
            segmentId: 'user-record:1',
          },
        },
      },
    };
    expect(
      normalizeDaemonEvent({ ...event, promptId: undefined })[0],
    ).toMatchObject({
      promptId: 'persisted-prompt',
      sourceRecordIds: ['user-record'],
      segmentId: 'user-record:1',
    });
    expect(normalizeDaemonEvent(event)[0]).toMatchObject({
      promptId: 'prompt-1',
    });
  });

  // 【補足】同じファイル名でも URI が異なれば別物として両方保持し、同じプロンプトのテキストと
  // 1 つのユーザーブロックにまとめること。retainedBytes（保持バイト数の見積もり）がブロックと一致することも確認する。
  it('keeps two same-name, different-URI links on one text message', () => {
    const links = [link(), link('https://example.com/report.pdf')];
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'Compare these', promptId: 'p1' },
        ...links.map((resourceLink) =>
          linkEvent(resourceLink, { promptId: 'p1' }),
        ),
      ],
      { now: 2 },
    );
    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]).toMatchObject({
      kind: 'user',
      text: 'Compare these',
      promptId: 'p1',
      resourceLinks: links,
    });
    expect(state.retainedBytes).toBe(
      estimateDaemonTranscriptBlockBytes(state.blocks[0]!),
    );
    expect(transcriptBlockToTerminalText(state.blocks[0]!)).toContain(
      '[file: report.pdf]',
    );
  });

  // 【補足】テキスト無し（添付だけ）のプロンプトが連続しても、promptId が違えば別ブロックにすること。
  // 同じ URI が別ターンで再び添付されても、重複除去で消さないこと。
  it('separates adjacent attachment-only prompts and repeated URIs across turns', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        linkEvent(link(), { promptId: 'p1' }),
        linkEvent(link(), { promptId: 'p2' }),
        { type: 'assistant.text.delta', text: 'Read', promptId: 'p2' },
        { type: 'assistant.done', promptId: 'p2' },
        linkEvent(link(), { promptId: 'p3' }),
      ],
      { now: 2 },
    );
    const users = state.blocks.filter((block) => block.kind === 'user');
    expect(users.map((block) => block.promptId)).toEqual(['p1', 'p2', 'p3']);
    expect(users.map((block) => block.text)).toEqual(['', '', '']);
    expect(users.map((block) => block.resourceLinks)).toEqual([
      [link()],
      [link()],
      [link()],
    ]);
  });

  // 【補足】同じプロンプト内で同じ URI が再送（エコー）された場合の挙動:
  //   1. URI で重複除去して 1 件にする。
  //   2. 後から届いたメタデータで欠けている項目を補い、既存の値（audience や _meta.retained）は残す。
  //   3. reducer は不変（immutable）に動き、前の状態 first は変更されない。
  //   4. 取り込んだ値は複製（clone）されるので、呼び出し元が incoming を後で書き換えても状態に影響しない。
  it('deduplicates echoes by URI, fills metadata, and leaves retained snapshots unchanged', () => {
    const original: DaemonResourceLink = {
      type: 'resource_link',
      uri: link().uri,
      name: 'report.pdf',
      mimeType: null,
      annotations: { audience: ['user'], priority: null },
      _meta: { retained: 'first' },
    };
    const first = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [linkEvent(original, { promptId: 'p1' })],
      { now: 2 },
    );
    const incoming = link();
    const second = reduceDaemonTranscriptEvents(
      first,
      [
        linkEvent(incoming, { promptId: 'p1' }),
        linkEvent(incoming, { promptId: 'p1' }),
      ],
      { now: 3 },
    );
    expect(first.blocks[0]).toMatchObject({ resourceLinks: [original] });
    expect(second.blocks[0]).toMatchObject({
      resourceLinks: [
        {
          ...incoming,
          annotations: { ...incoming.annotations, audience: ['user'] },
          _meta: { ...incoming._meta, retained: 'first' },
        },
      ],
    });
    expect(second.retainedBytes).toBe(
      estimateDaemonTranscriptBlockBytes(second.blocks[0]!),
    );
    incoming.annotations!._meta!['labels'] = ['changed'];
    incoming._meta!['owner'] = 'changed';
    expect(second.blocks[0]).toMatchObject({
      resourceLinks: [
        {
          annotations: { _meta: { labels: ['report'] } },
          _meta: { owner: { label: 'attachments' } },
        },
      ],
    });
  });

  // 【補足】同じ promptId でも保存記録（sourceRecordIds）が異なれば別ブロックに分けること。
  // また新しい状態のブロックを書き換えても、前の状態 initial のブロックに波及しない（深いコピーされている）こと。
  it('separates persisted record boundaries within a prompt and clones retained link metadata', () => {
    const initial = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [linkEvent(link(), { promptId: 'p1', sourceRecordIds: ['record-1'] })],
      { now: 2 },
    );
    const appended = reduceDaemonTranscriptEvents(
      initial,
      [
        linkEvent(link('transit://attachment-2'), {
          promptId: 'p1',
          sourceRecordIds: ['record-1'],
        }),
      ],
      { now: 3 },
    );
    const block = appended.blocks[0]!;
    if (block.kind !== 'user') throw new Error('Expected user block');
    block.resourceLinks![0]!._meta!['owner'] = 'changed in the new snapshot';
    expect(initial.blocks[0]).toMatchObject({
      resourceLinks: [{ _meta: { owner: { label: 'attachments' } } }],
    });
    const separate = reduceDaemonTranscriptEvents(
      initial,
      [linkEvent(link(), { promptId: 'p1', sourceRecordIds: ['record-2'] })],
      { now: 3 },
    );
    expect(separate.blocks.map((block) => block.sourceRecordIds)).toEqual([
      ['record-1'],
      ['record-2'],
    ]);
  });

  // 【補足】promptId 不明のまま届いたテキストに、後続のリンクイベントの promptId を後から埋める（backfill）。
  // その際も retainedBytes が全ブロックの見積もり合計と一致し続けること。
  it('backfills prompt identity without losing retention accounting', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1 }),
      [
        { type: 'user.text.delta', text: 'Read this' },
        linkEvent(link(), { promptId: 'p1' }),
        linkEvent(link(), { promptId: 'p2' }),
      ],
      { now: 2 },
    );
    expect(state.blocks).toHaveLength(2);
    expect(state.blocks[0]).toMatchObject({
      text: 'Read this',
      promptId: 'p1',
    });
    expect(state.retainedBytes).toBe(
      state.blocks.reduce(
        (bytes, block) => bytes + estimateDaemonTranscriptBlockBytes(block),
        0,
      ),
    );
  });

  // 【補足】session.rewound（会話の巻き戻し）で対象ターン以降の添付だけのブロックが削除されること、
  // reset() で全ブロックと保持バイト数が 0 に戻り、その後も新しいリンクを正常に受け付けることを確認する。
  it('prunes attachment-only turns on rewind and clears resource links on reset', () => {
    const store = createDaemonTranscriptStore({ now: 1 });
    store.dispatch([
      linkEvent(link(), { promptId: 'p1' }),
      { type: 'assistant.text.delta', text: 'first reply', promptId: 'p1' },
      { type: 'assistant.done' },
      linkEvent(link('transit://attachment-2'), { promptId: 'p2' }),
    ]);
    store.dispatch({
      type: 'session.rewound',
      promptId: 'p2',
      targetTurnIndex: 1,
    });
    const rewound = store.getSnapshot();
    expect(rewound.blocks).toHaveLength(2);
    expect(rewound.blocks[0]).toMatchObject({ resourceLinks: [link()] });
    expect(rewound.retainedBytes).toBe(
      rewound.blocks.reduce(
        (bytes, block) => bytes + estimateDaemonTranscriptBlockBytes(block),
        0,
      ),
    );
    store.reset();
    expect(store.getSnapshot().blocks).toEqual([]);
    expect(store.getSnapshot().retainedBytes).toBe(0);
    store.dispatch(linkEvent(link(), { promptId: 'new-prompt' }));
    expect(store.getSnapshot().blocks[0]).toMatchObject({
      resourceLinks: [link()],
    });
  });

  // 【補足】メモリ上限 maxRetainedBytes（ここでは 8,000 バイト）に対して、リンクの巨大なメタデータ
  // （5,000 文字の description）も保持量として数え、上限超過時に古いターン（p1）が追い出されることを確認する。
  it('counts large link metadata against the live retention budget', () => {
    const state = reduceDaemonTranscriptEvents(
      createDaemonTranscriptState({ now: 1, maxRetainedBytes: 8_000 }),
      [
        linkEvent(
          { ...link(), description: 'x'.repeat(5_000) },
          { promptId: 'p1' },
        ),
        { type: 'assistant.text.delta', text: 'Read' },
        { type: 'assistant.done' },
        linkEvent(link(), { promptId: 'p2' }),
      ],
      { now: 2 },
    );
    expect(state.blocks.some((block) => block.promptId === 'p1')).toBe(false);
    expect(state.retainedBytes).toBe(
      state.blocks.reduce(
        (bytes, block) => bytes + estimateDaemonTranscriptBlockBytes(block),
        0,
      ),
    );
  });
});

// 【補足】保存済み会話記録（チャットレコード）からの transcript 復元。記録は parentUuid で木構造になっており、
// 巻き戻しなどで分岐した場合は「最新記録から親をたどった枝（アクティブブランチ）」だけを表示する。
// この例では user-1 → active-answer → user-2 が有効な枝で、abandoned-answer / abandoned-user は捨てられた枝。
// リンクは記録の systemPayload.resourceLinks に保存されている。
// 最後の 2 行で、投影が決定的（同じ入力から同じ結果）であり、入力の記録を書き換えないことも確認している。
describe('persisted user resource-link projection', () => {
  it('restores text and attachment-only prompts on the active branch with their identities', () => {
    const firstLinks = [link(), link('https://example.com/report.pdf')];
    const record = (
      uuid: string,
      parentUuid: string | null,
      overrides: Record<string, unknown> = {},
    ): Record<string, unknown> => ({
      uuid,
      parentUuid,
      sessionId: 'session-1',
      timestamp: '2026-09-17T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [] },
      ...overrides,
    });
    const records = [
      record('user-1', null, {
        daemonPromptId: 'p1',
        message: { role: 'user', parts: [{ text: 'Compare these' }] },
        systemPayload: { resourceLinks: firstLinks },
      }),
      record('abandoned-answer', 'user-1', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'old reply' }] },
      }),
      record('abandoned-user', 'abandoned-answer', {
        systemPayload: {
          resourceLinks: [link('transit://abandoned-attachment')],
        },
      }),
      record('active-answer', 'user-1', {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'active reply' }] },
      }),
      record('user-2', 'active-answer', {
        daemonPromptId: 'p2',
        systemPayload: { resourceLinks: [link()] },
      }),
    ];
    const projection = projectChatRecordsToDaemonTranscript(records);
    expect(projection.complete).toBe(true);
    expect(projection.blocks).toHaveLength(3);
    expect(projection.blocks[0]).toMatchObject({
      kind: 'user',
      text: 'Compare these',
      sourceRecordIds: ['user-1'],
      promptId: 'p1',
      resourceLinks: firstLinks,
    });
    expect(projection.blocks[1]).toMatchObject({
      kind: 'assistant',
      text: 'active reply',
      sourceRecordIds: ['active-answer'],
    });
    expect(projection.blocks[2]).toMatchObject({
      kind: 'user',
      text: '',
      sourceRecordIds: ['user-2'],
      promptId: 'p2',
      resourceLinks: [link()],
    });
    expect(projectChatRecordsToDaemonTranscript(records)).toEqual(projection);
    expect(records[0]!.systemPayload).toEqual({ resourceLinks: firstLinks });
  });
});
