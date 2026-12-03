import { describe, expect, it } from 'vitest';
import {
  createDaemonTranscriptStore,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import type { Message } from '../adapters/types';
import {
  messageDeletionGroups,
  restoreLocalDeletionBlocks,
  removeDeletedMessageBlocks,
} from './message-deletion';

// 【補足】このファイルの役割: utils/message-deletion.ts のテスト。
// Web Shell ではトランスクリプト（会話履歴）上のメッセージを「1 往復（ユーザー発言 + 思考 + ツール + 応答）」
// 単位で削除できる。削除はデーモン側の履歴にも反映され、その後トランスクリプトを再読み込み（replay）する。
// 関数の役割:
//   - messageDeletionGroups: 画面上の各メッセージ ID → 所属する削除グループ ID の対応表（Map）を作る。
//     hooks/useMessageDeletion.ts が「このメッセージを消すと一緒に消えるのはどれか」を決めるのに使う。
//   - removeDeletedMessageBlocks: 削除確定したブロックをトランスクリプトストアから即座に取り除く。
//   - restoreLocalDeletionBlocks: 再読み込み後、サーバー履歴には存在しないローカル専用ブロック
//     （/stats などローカルコマンドの表示。promptId が 'local-command:' で始まる）を、
//     元の前後関係（アンカー）に基づいて正しい位置へ戻す。
// 呼び出し元: hooks/useMessageDeletion.ts、daemon/session/DaemonSessionProvider.tsx。
// ストアは SDK の createDaemonTranscriptStore（本物の実装）を使い、モックではなく実際の挙動で検証している。

// 【補足】削除グループの定義（デーモンから得る情報に相当）。
// グループ a は 2 つの promptId（続き生成のエイリアス 'pa-retry' を含む）と 2 つの記録 ID（recordIds）を持つ。
const groups = [
  {
    id: 'a',
    promptId: 'pa',
    promptIds: ['pa', 'pa-retry'],
    recordIds: ['ra', 'ra-answer'],
  },
  { id: 'b', promptId: 'pb', recordIds: ['rb'] },
];

// 【補足】各メッセージがどの削除グループに属するかの判定（messageDeletionGroups）を検証する。
describe('message deletion identity', () => {
  // 【補足】promptId を持たない思考（thinking）やツールグループも直前のプロンプトに属し、
  // 続き生成（'pa-retry'）の応答も同じグループ a にまとめられる（5 件すべて 'a'）。
  it('links thought, tools, split replies and continuation aliases to one prompt', () => {
    const messages: Message[] = [
      { id: 'u', role: 'user', content: 'question', promptId: 'pa' },
      { id: 't', role: 'thinking', content: 'thinking' },
      { id: 'tools', role: 'tool_group', tools: [] },
      { id: 'answer', role: 'assistant', content: 'answer', promptId: 'pa' },
      {
        id: 'retry',
        role: 'assistant',
        content: 'continued',
        promptId: 'pa-retry',
      },
    ];
    expect([...messageDeletionGroups(messages, groups).values()]).toEqual(
      Array(5).fill('a'),
    );
  });

  // 【補足】履歴を再読み込みしたメッセージは通信時の promptId を持たないが、
  // sourceRecordIds（デーモンの履歴レコード ID）でグループを特定できる。
  it('maps replayed records without transport prompt IDs', () => {
    expect([
      ...messageDeletionGroups(
        [
          {
            id: 'u',
            role: 'user',
            content: 'question',
            sourceRecordIds: ['ra'],
          },
          {
            id: 'a',
            role: 'assistant',
            content: 'answer',
            sourceRecordIds: ['ra-answer'],
          },
        ],
        groups,
      ).values(),
    ]).toEqual(['a', 'a']);
  });

  // 【補足】どのグループにも対応しないユーザー発言と、その後の応答を、直前のグループ a に
  // 誤って含めない（含めると無関係なメッセージまで一緒に削除されてしまう）。対応表に載らないだけ。
  it('does not attach unknown prompts to the preceding group', () => {
    const result = messageDeletionGroups(
      [
        { id: 'u', role: 'user', content: 'question', promptId: 'pa' },
        { id: 'unknown', role: 'user', content: 'unmapped' },
        { id: 'unknown-answer', role: 'assistant', content: 'answer' },
      ],
      groups,
    );
    expect([...result.entries()]).toEqual([['u', 'a']]);
  });

  // 【補足】ローカルコマンド /stats と /context を続けて実行し、結果が非同期に交互に届いた場合でも、
  // 「直前のコマンドに属する」という位置ベースではなく localCommandId で正しく紐付ける。
  it('uses explicit local execution identity when asynchronous results interleave', () => {
    const messages: Message[] = [
      {
        id: 's',
        role: 'user',
        content: '/stats',
        localCommandId: 'local-command:s',
      },
      {
        id: 'c',
        role: 'user',
        content: '/context',
        localCommandId: 'local-command:c',
      },
      {
        id: 'sr',
        role: 'system',
        content: 'stats',
        variant: 'info',
        localCommandId: 'local-command:s',
      },
      {
        id: 'cr',
        role: 'system',
        content: 'context',
        variant: 'info',
        localCommandId: 'local-command:c',
      },
    ];
    expect([...messageDeletionGroups(messages, []).values()]).toEqual([
      'local-command:s',
      'local-command:c',
      'local-command:s',
      'local-command:c',
    ]);
  });
});

// 【補足】再読み込み後にローカル専用ブロックを正しい位置へ戻す処理と、削除の即時反映を検証する。
describe('local history restoration', () => {
  // 【補足】テスト用のユーザーブロックを作るヘルパー（text には promptId をそのまま入れて識別しやすくしている）。
  const block = (id: string, promptId: string): DaemonTranscriptBlock => ({
    id,
    kind: 'user',
    text: promptId,
    promptId,
    clientReceivedAt: 0,
    createdAt: 0,
    updatedAt: 0,
  });

  // 【補足】再読み込み前（live）のブロックは promptId しか持たず、再読み込み後（replay）のブロックは
  // promptId と記録 ID を持つ。promptId 'p' で両者を同一とみなし、ローカルブロックを 'p' の直前に戻す。
  it('matches prompt-only live anchors with record-backed replay anchors', () => {
    const local = block('local', 'local-command:stats');
    const store = createDaemonTranscriptStore({
      blocks: [{ ...block('replay', 'p'), sourceRecordIds: ['record-p'] }],
    });
    restoreLocalDeletionBlocks(store, [local, block('live', 'p')]);
    expect(store.getSnapshot().blocks.map((item) => item.id)).toEqual([
      'local',
      'replay',
    ]);
  });

  // 【補足】再読み込みしたブロックとローカルブロックの ID が衝突（どちらも 'local'）した場合、
  // 再読み込み側に "reloaded:<UUID>" の新しい ID を振り直す。crypto.randomUUID が使えない
  // 非安全コンテキスト（http:// で開いた場合）でも動くことを、randomUUID を一時的に消して確認する。
  // try/finally で必ず元のプロパティ記述子（descriptor）に戻し、他のテストへの影響を防いでいる。
  it('remaps replayed local ids without crypto.randomUUID (non-secure context)', () => {
    const cryptoObject = globalThis.crypto;
    const descriptor = Object.getOwnPropertyDescriptor(
      cryptoObject,
      'randomUUID',
    );
    Object.defineProperty(cryptoObject, 'randomUUID', {
      value: undefined,
      configurable: true,
    });
    try {
      const store = createDaemonTranscriptStore({
        blocks: [block('local', 'p')],
      });
      restoreLocalDeletionBlocks(store, [
        block('local', 'local-command:stats'),
      ]);
      const ids = store.getSnapshot().blocks.map((item) => item.id);
      expect(ids).toHaveLength(2);
      expect(ids[0]).toMatch(
        /^reloaded:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      expect(ids[1]).toBe('local');
    } finally {
      if (descriptor) {
        Object.defineProperty(cryptoObject, 'randomUUID', descriptor);
      } else {
        delete (cryptoObject as { randomUUID?: unknown }).randomUUID;
      }
    }
  });

  // 【補足】再読み込みが一度失敗してキャッシュに古いアンカー（old-a, old-b）しか残っていない場合、
  // 次の復元では現在のスナップショット（live）の並び順を基準にローカルブロックを配置する。
  it('uses current order when a failed reload cache has no surviving anchors', () => {
    const local = block('local', 'local-command:stats');
    const store = createDaemonTranscriptStore();
    restoreLocalDeletionBlocks(store, [
      block('old-a', 'old-a'),
      local,
      block('old-b', 'old-b'),
    ]);
    store.reset({ blocks: [block('new-a', 'new-a'), block('new-b', 'new-b')] });
    restoreLocalDeletionBlocks(store, [
      local,
      block('live-a', 'new-a'),
      block('live-b', 'new-b'),
    ]);
    expect(store.getSnapshot().blocks.map((item) => item.id)).toEqual([
      'local',
      'new-a',
      'new-b',
    ]);
  });

  // 【補足】ストリーミング中（ユーザー・応答・思考の各テキストが逐次届いている途中）に、別の古いプロンプトを
  // 削除しても、現在書き込み中のブロックを指す active*BlockId が維持されること。
  // 維持されないと次の差分（delta）が新しいブロックとして分裂してしまう。
  // 逆に書き込み中のプロンプト自体を削除したら active*BlockId は undefined にクリアされる。
  it.each([
    { kind: 'user', type: 'user.text.delta', field: 'activeUserBlockId' },
    {
      kind: 'assistant',
      type: 'assistant.text.delta',
      field: 'activeAssistantBlockId',
    },
    {
      kind: 'thought',
      type: 'thought.text.delta',
      field: 'activeThoughtBlockId',
    },
  ] as const)(
    'preserves the surviving streaming $kind anchor',
    ({ kind, type, field }) => {
      const store = createDaemonTranscriptStore();
      store.dispatch([
        { type: 'user.text.delta', promptId: 'old', text: 'old' },
      ]);
      store.dispatch([
        { type: 'user.text.delta', promptId: 'live', text: 'live' },
      ]);
      store.dispatch([{ type, promptId: 'live', text: 'first' }]);
      const active = store.getSnapshot()[field];
      expect(active).toBeDefined();
      removeDeletedMessageBlocks(store, [], ['old']);
      expect(store.getSnapshot()[field]).toBe(active);
      store.dispatch([{ type, promptId: 'live', text: 'next' }]);
      expect(
        store.getSnapshot().blocks.filter((item) => item.kind === kind),
      ).toHaveLength(1);
      removeDeletedMessageBlocks(store, [], ['live']);
      expect(store.getSnapshot()[field]).toBeUndefined();
    },
  );

  // 【補足】削除前の並び: A, ローカル, B, C。再読み込み後は A と B だけが残り、しかも B のブロック ID が
  // ローカルブロックと同じ 'user-2' に衝突している。期待結果:
  //   1. ローカルブロックは生き残ったプロンプト A と B の間に戻る
  //   2. ローカルブロックは元の ID を保ち、衝突した側の ID が振り直されて ID は 3 つとも一意
  //   3. 同じ復元をもう一度実行しても重複挿入されない（冪等）
  it('keeps local blocks between surviving prompts and preserves IDs on replay collisions', () => {
    const local = block('user-2', 'local-command:tools');
    const before = [
      block('user-1', 'A'),
      local,
      block('user-3', 'B'),
      block('user-4', 'C'),
    ];
    const store = createDaemonTranscriptStore({
      blocks: [block('user-1', 'A'), block('user-2', 'B')],
    });
    restoreLocalDeletionBlocks(store, before);
    expect(store.getSnapshot().blocks.map((item) => item.promptId)).toEqual([
      'A',
      'local-command:tools',
      'B',
    ]);
    expect(store.getSnapshot().blocks[1]!.id).toBe(local.id);
    expect(
      new Set(store.getSnapshot().blocks.map((item) => item.id)).size,
    ).toBe(3);
    restoreLocalDeletionBlocks(store, before);
    expect(store.getSnapshot().blocks).toHaveLength(3);
  });

  // 【補足】先頭ブロック（head）は記録 ID で一致するが、末尾は live と replay で識別子が変わって一致しない場合、
  // 一致する head の直後にローカルブロックを置く。
  it('keeps local blocks after the replay head when live tail identities change', () => {
    const head = {
      ...block('head', 'old'),
      promptId: undefined,
      sourceRecordIds: ['r1'],
    };
    const local = block('local', 'local-command:stats');
    const store = createDaemonTranscriptStore({
      blocks: [
        head,
        {
          ...block('tail-replay', 'new'),
          promptId: undefined,
          sourceRecordIds: ['r2'],
        },
      ],
    });
    restoreLocalDeletionBlocks(store, [head, local, block('tail-live', 'p2')]);
    expect(store.getSnapshot().blocks.map((item) => item.id)).toEqual([
      'head',
      'local',
      'tail-replay',
    ]);
  });

  // 【補足】記録 'r1'（とプロンプト 'p1'）の削除が確定したら、再読み込みを待たずに即座に取り除く。
  // 消えるのは r1 のユーザー発言とその応答（r1-answer）だけで、間に挟まったローカルコマンドの表示（echo）や
  // バックグラウンド通知（notice）、他のターンは残る。その後の復元処理でも並びが変わらないこと。
  it('prunes confirmed deletion immediately while retaining other turns and local commands', () => {
    const local = {
      ...block('echo', ''),
      promptId: undefined,
      meta: { localCommandId: 'local-command:extension' },
    };
    const first = {
      ...block('first', ''),
      promptId: undefined,
      sourceRecordIds: ['r1'],
    };
    const firstReply = {
      ...block('answer', ''),
      kind: 'assistant' as const,
      promptId: undefined,
      sourceRecordIds: ['r1-answer'],
    };
    const next = {
      ...block('next', ''),
      promptId: undefined,
      sourceRecordIds: ['r2'],
    };
    const store = createDaemonTranscriptStore({
      blocks: [
        first,
        local,
        firstReply,
        {
          ...block('notice', ''),
          kind: 'status',
          promptId: undefined,
          source: 'background_notification',
          sourceRecordIds: ['notice-record'],
        },
        next,
        block('answer2', 'p2'),
      ],
    });
    removeDeletedMessageBlocks(store, ['r1'], ['p1']);
    expect(store.getSnapshot().blocks.map((item) => item.id)).toEqual([
      'echo',
      'notice',
      'next',
      'answer2',
    ]);
    restoreLocalDeletionBlocks(store, store.getSnapshot().blocks);
    expect(store.getSnapshot().blocks.map((item) => item.id)).toEqual([
      'echo',
      'notice',
      'next',
      'answer2',
    ]);
  });

  // 【補足】再読み込みが失敗してサーバー側ブロックが 1 つもない場合でも、ローカルメッセージは消さずに残す。
  // その後、再読み込みが成功（store.reset）したら、失敗時の状態を元にしても A と B の間に正しく戻せる。
  it('retains local messages when reload fails without any server blocks', () => {
    const local = block('local', 'local-command:tools');
    const store = createDaemonTranscriptStore();
    restoreLocalDeletionBlocks(store, [
      block('before', 'A'),
      local,
      block('after', 'B'),
    ]);
    expect(store.getSnapshot().blocks).toEqual([local]);
    const afterFailure = store.getSnapshot().blocks;
    restoreLocalDeletionBlocks(store, afterFailure);
    store.reset({
      blocks: [block('new-before', 'A'), block('new-after', 'B')],
    });
    restoreLocalDeletionBlocks(store, afterFailure);
    expect(store.getSnapshot().blocks.map((item) => item.promptId)).toEqual([
      'A',
      'local-command:tools',
      'B',
    ]);
  });
});

// 【補足】ターン a の途中で読み取り専用ローカルコマンド（/stats）を実行した場合、その結果表示は
// local-command:stats のグループに属するが、その後に届いたツール・応答はローカルコマンドではなく
// 元のターン a に属すること（ローカルコマンドを消したときにモデル出力まで消えないように）。
it('keeps a local read-only result from taking ownership of subsequent model output', () => {
  const messages: Message[] = [
    { id: 'u', role: 'user', content: 'question', promptId: 'pa' },
    {
      id: 'local-echo',
      role: 'user',
      content: '/stats',
      localCommandId: 'local-command:stats',
    },
    {
      id: 'status',
      role: 'system',
      variant: 'info',
      content: 'stats',
      localCommandId: 'local-command:stats',
    },
    { id: 'tools', role: 'tool_group', tools: [] },
    { id: 'reply', role: 'assistant', content: 'reply' },
  ];
  const map = messageDeletionGroups(messages, groups);
  expect(map.get('status')).toBe('local-command:stats');
  expect(map.get('tools')).toBe('a');
  expect(map.get('reply')).toBe('a');
});
