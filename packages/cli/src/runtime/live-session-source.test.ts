/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  classifyTopLevelConversationSource,
  isReservedLiveSessionSource,
  isReservedStandaloneSessionSource,
  readLoadableConversationSession,
  readLoadableLiveConversationMetadata,
  type ConversationSessionMetadataStore,
  type LiveSessionCreationMetadata,
} from './live-session-source.js';

// 【補足】このファイルの役割: live-session-source.ts の単体テスト。永続化されたセッションの作成時メタデータ
// （parentSessionId / sourceType / sourceId）から、そのセッションが
// 「live（リアルタイム音声 realtime_voice 由来）」か「standalone（単独会話）」か、
// 新形式（explicit）か旧形式（legacy）かを分類し、親子関係（lineage, 系譜）が正当かを判定するロジックを検証する。
// 呼び出し元は serve/acp-http/dispatch.ts や serve/server/session-restore.ts など。
// 不正・偽装・循環した親子関係を読み込み可能と誤判定すると、別種のセッションとして復元されてしまうため、
// 「拒否すべきものを確実に拒否する」ケースが多い。
//
// 【補足】以下はテスト用のセッション id（UUID 形式）。名前が各ケースの役割を表す:
// LIVE=live のトップレベル, LEGACY=旧形式 standalone, EXPLICIT=新形式 standalone, *_CHILD=その子,
// DELETED_PARENT=ストアに存在しない親, ORPHAN=親が消えた旧形式の子, GRANDCHILD=孫（深さ 2）,
// SELF=自分自身が親, CYCLE_A/B=互いを親にする循環, V7/NIL/AGENT=旧ビルドが書いた RFC-4122 v1-v5 以外の親 id。
const LIVE_ID = '550e8400-e29b-41d4-a716-446655440000';
const LIVE_CHILD_ID = '550e8400-e29b-41d4-a716-446655440001';
const LEGACY_ID = '550e8400-e29b-41d4-a716-446655440002';
const LEGACY_CHILD_ID = '550e8400-e29b-41d4-a716-446655440003';
const EXPLICIT_ID = '550e8400-e29b-41d4-a716-446655440004';
const EXPLICIT_CHILD_ID = '550e8400-e29b-41d4-a716-446655440005';
const DELETED_PARENT_ID = '550e8400-e29b-41d4-a716-446655440006';
const ORPHAN_ID = '550e8400-e29b-41d4-a716-446655440007';
const GRANDCHILD_ID = '550e8400-e29b-41d4-a716-446655440008';
const ATTRIBUTED_CHILD_ID = '550e8400-e29b-41d4-a716-446655440009';
const MALFORMED_LIVE_ID = '550e8400-e29b-41d4-a716-44665544000a';
const SELF_ID = '550e8400-e29b-41d4-a716-44665544000b';
const CYCLE_A_ID = '550e8400-e29b-41d4-a716-44665544000c';
const CYCLE_B_ID = '550e8400-e29b-41d4-a716-44665544000d';
const LEGACY_CHILD_OF_EXPLICIT_ID = '550e8400-e29b-41d4-a716-44665544000e';
const SELF_STANDALONE_ID = '550e8400-e29b-41d4-a716-44665544000f';
const MALFORMED_PARENT_STANDALONE_ID = '550e8400-e29b-41d4-a716-446655440010';
const ATTRIBUTED_STANDALONE_CHILD_ID = '550e8400-e29b-41d4-a716-446655440011';
const STANDALONE_CHILD_OF_LIVE_ID = '550e8400-e29b-41d4-a716-446655440012';
const STANDALONE_CYCLE_A_ID = '550e8400-e29b-41d4-a716-446655440013';
const STANDALONE_CYCLE_B_ID = '550e8400-e29b-41d4-a716-446655440014';
const STANDALONE_CHILD_OF_LEGACY_ID = '550e8400-e29b-41d4-a716-446655440015';
const NIL_PARENT_STANDALONE_ID = '550e8400-e29b-41d4-a716-446655440016';
const V7_PARENT_ID = '01890a5d-ac96-774b-bcce-b302099a8057';
const V7_CHILD_ID = '550e8400-e29b-41d4-a716-446655440017';
const AGENT_PARENT_ID = `${LIVE_ID}-agent-worker`;
const AGENT_CHILD_ID = '550e8400-e29b-41d4-a716-446655440018';

// 【補足】ConversationSessionMetadataStore の簡易フェイク。'active' の場所だけに records があり、
// 'archived' では常に「読めない（undefined）」を返す。
function createStore(
  records: ReadonlyMap<string, LiveSessionCreationMetadata>,
): ConversationSessionMetadataStore {
  return {
    async readCreationMetadataIfReadable(sessionId, state) {
      return state === 'active' ? records.get(sessionId) : undefined;
    },
  };
}

describe('conversation session source classification', () => {
  // 【補足】id → 作成時メタデータの対応表。各ケースが意図する状況は id 名と下記コメントを参照。
  const records = new Map<string, LiveSessionCreationMetadata>([
    [LIVE_ID, { sourceType: 'default', sourceId: 'realtime_voice:call-1' }],
    [LIVE_CHILD_ID, { parentSessionId: LIVE_ID }],
    [LEGACY_ID, { sourceType: 'default' }],
    [LEGACY_CHILD_ID, { parentSessionId: LEGACY_ID }],
    [EXPLICIT_ID, { sourceType: 'standalone' }],
    [
      EXPLICIT_CHILD_ID,
      { sourceType: 'standalone', parentSessionId: DELETED_PARENT_ID },
    ],
    [ORPHAN_ID, { parentSessionId: DELETED_PARENT_ID }],
    [GRANDCHILD_ID, { parentSessionId: LEGACY_CHILD_ID }],
    [
      ATTRIBUTED_CHILD_ID,
      {
        parentSessionId: LIVE_ID,
        sourceType: 'default',
        sourceId: 'realtime_voice:forged-worker',
      },
    ],
    [MALFORMED_LIVE_ID, { sourceType: 'default', sourceId: 'realtime_voice:' }],
    [SELF_ID, { parentSessionId: SELF_ID }],
    [CYCLE_A_ID, { parentSessionId: CYCLE_B_ID }],
    [CYCLE_B_ID, { parentSessionId: CYCLE_A_ID }],
    [LEGACY_CHILD_OF_EXPLICIT_ID, { parentSessionId: EXPLICIT_ID }],
    [
      SELF_STANDALONE_ID,
      { sourceType: 'standalone', parentSessionId: SELF_STANDALONE_ID },
    ],
    // A parent spelling the store cannot resolve leaves an explicit
    // standalone child self-describing, like a deleted parent would.
    // ストアが解決できない表記の親 id を持つ explicit な standalone 子は、親が削除された場合と同様に
    // 自己記述的（self-describing: 自分のメタデータだけで種別が決まる）として扱われる。
    [
      MALFORMED_PARENT_STANDALONE_ID,
      { sourceType: 'standalone', parentSessionId: 'not-a-session-id' },
    ],
    // A forged `sourceId` must not ride the explicit-standalone child
    // shortcut, which is reached before the legacy source-pairing guard.
    // 偽装された `sourceId` を持つ子が、explicit standalone 子の近道判定に便乗して通ってはならない。
    // その近道は、旧形式の source 組み合わせチェックより前に評価されるため、ここで別途弾く必要がある。
    [
      ATTRIBUTED_STANDALONE_CHILD_ID,
      {
        sourceType: 'standalone',
        sourceId: 'realtime_voice:forged-worker',
        parentSessionId: EXPLICIT_ID,
      },
    ],
    // An explicit standalone child is self-describing, but a parent that is
    // still readable and contradicts depth-1 standalone lineage disqualifies it.
    // explicit standalone 子は自己記述的だが、親がまだ読めて、しかも「深さ 1 の standalone 系譜」
    // （親が standalone のトップレベル）と矛盾する場合は失格になる。
    [
      STANDALONE_CHILD_OF_LIVE_ID,
      { sourceType: 'standalone', parentSessionId: LIVE_ID },
    ],
    [
      STANDALONE_CYCLE_A_ID,
      { sourceType: 'standalone', parentSessionId: STANDALONE_CYCLE_B_ID },
    ],
    [
      STANDALONE_CYCLE_B_ID,
      { sourceType: 'standalone', parentSessionId: STANDALONE_CYCLE_A_ID },
    ],
    [
      STANDALONE_CHILD_OF_LEGACY_ID,
      { sourceType: 'standalone', parentSessionId: LEGACY_ID },
    ],
    // Parents older builds could persist: nil, v7, and agent-suffixed ids are
    // not RFC-4122 v1-v5, but the store resolves them, so lineage must too.
    // 旧ビルドが保存し得た親 id: nil・v7・エージェント接尾辞付き id は RFC-4122 v1-v5 ではないが、
    // ストアはそれらを解決できるので、系譜の判定でも解決できなければならない。
    [
      NIL_PARENT_STANDALONE_ID,
      {
        sourceType: 'standalone',
        parentSessionId: '00000000-0000-0000-0000-000000000000',
      },
    ],
    [V7_PARENT_ID, { sourceType: 'default' }],
    [V7_CHILD_ID, { parentSessionId: V7_PARENT_ID }],
    [
      AGENT_PARENT_ID,
      { sourceType: 'default', sourceId: 'realtime_voice:call-agent' },
    ],
    [AGENT_CHILD_ID, { parentSessionId: AGENT_PARENT_ID }],
  ]);
  const store = createStore(records);

  // 【補足】isReserved*() は「その source 文字列が予約済みか」だけを見る緩い判定。
  // 'realtime_voice:'（コロンの後が空）のように完全な検証では不正でも、予約済みとしては true になることを確認する。
  // 【推測】予約済みの値をユーザーが勝手に使えないようにする入口チェックとして使われる。
  it('reserves Live and standalone source strings before full validation', () => {
    expect(
      isReservedLiveSessionSource({
        sourceType: 'default',
        sourceId: 'realtime_voice:',
      }),
    ).toBe(true);
    expect(
      isReservedStandaloneSessionSource({ sourceType: 'standalone' }),
    ).toBe(true);
  });

  // 【補足】親を持たないトップレベルのメタデータの分類規則を確認する。
  // live/explicit、standalone/legacy、standalone/explicit の 3 種と、
  // standalone なのに sourceId を持つ矛盾した組み合わせは undefined（分類不能）になること。
  // 末尾の `!` は「undefined ではない」と型チェッカーに伝える非 null アサーション。
  it('classifies compatible top-level sources', () => {
    expect(
      classifyTopLevelConversationSource(records.get(LIVE_ID)!),
    ).toMatchObject({ kind: 'live', persistence: 'explicit' });
    expect(
      classifyTopLevelConversationSource(records.get(LEGACY_ID)!),
    ).toMatchObject({ kind: 'standalone', persistence: 'legacy' });
    expect(
      classifyTopLevelConversationSource(records.get(EXPLICIT_ID)!),
    ).toMatchObject({ kind: 'standalone', persistence: 'explicit' });
    expect(
      classifyTopLevelConversationSource({
        sourceType: 'standalone',
        sourceId: 'unexpected',
      }),
    ).toBeUndefined();
  });

  // 【補足】ストア経由で読んだときの最終的な kind / persistence を表形式で検証する。
  // 旧形式の子は親の kind を引き継いで legacy に、explicit standalone 子は親の状態に関わらず explicit になる。
  // `as const` で配列要素をリテラル型のタプルにし、テスト関数の引数型を正確にしている。
  it.each([
    [LIVE_ID, 'live', 'explicit'],
    [LIVE_CHILD_ID, 'live', 'legacy'],
    [LEGACY_ID, 'standalone', 'legacy'],
    [LEGACY_CHILD_ID, 'standalone', 'legacy'],
    [EXPLICIT_ID, 'standalone', 'explicit'],
    [EXPLICIT_CHILD_ID, 'standalone', 'explicit'],
    [LEGACY_CHILD_OF_EXPLICIT_ID, 'standalone', 'legacy'],
    [STANDALONE_CHILD_OF_LEGACY_ID, 'standalone', 'explicit'],
    [MALFORMED_PARENT_STANDALONE_ID, 'standalone', 'explicit'],
    [NIL_PARENT_STANDALONE_ID, 'standalone', 'explicit'],
    [V7_CHILD_ID, 'standalone', 'legacy'],
    [AGENT_CHILD_ID, 'live', 'legacy'],
  ] as const)(
    'classifies %s as %s %s',
    async (sessionId, kind, persistence) => {
      await expect(
        readLoadableConversationSession(sessionId, store),
      ).resolves.toMatchObject({ kind, persistence });
    },
  );

  // 【補足】親が読めて分類できた場合、結果の parentSource に親の分類（系譜が証明された証拠）が入ることを確認する。
  it.each([
    // Parent readable and classified: lineage is proven.
    // 親が読めて分類できた: 系譜が証明された。
    [LEGACY_CHILD_ID, { kind: 'standalone', persistence: 'legacy' }],
    [
      LEGACY_CHILD_OF_EXPLICIT_ID,
      { kind: 'standalone', persistence: 'explicit' },
    ],
    [LIVE_CHILD_ID, { kind: 'live', persistence: 'explicit' }],
    [
      STANDALONE_CHILD_OF_LEGACY_ID,
      { kind: 'standalone', persistence: 'legacy' },
    ],
    [V7_CHILD_ID, { kind: 'standalone', persistence: 'legacy' }],
    [AGENT_CHILD_ID, { kind: 'live', persistence: 'explicit' }],
  ] as const)(
    'reports the proven parent lineage for %s',
    async (sessionId, lineage) => {
      await expect(
        readLoadableConversationSession(sessionId, store),
      ).resolves.toMatchObject({ parentSource: lineage });
    },
  );

  it.each([
    EXPLICIT_ID,
    LEGACY_ID,
    LIVE_ID,
    EXPLICIT_CHILD_ID,
    MALFORMED_PARENT_STANDALONE_ID,
    NIL_PARENT_STANDALONE_ID,
  ])('leaves the parent lineage unproven for %s', async (sessionId) => {
    // Top-level sessions have no parent, and an explicit standalone child
    // whose parent was archived away or deleted cannot produce one. Callers
    // that need proven lineage must reject on this rather than on `kind`.
    // トップレベルのセッションには親が無く、親がアーカイブで消えた/削除された explicit standalone 子も
    // 親の分類を出せない。系譜の証明が必要な呼び出し側は `kind` ではなく、この parentSource の有無で拒否すること。
    const result = await readLoadableConversationSession(sessionId, store);
    expect(result).toBeDefined();
    expect(result?.parentSource).toBeUndefined();
  });

  // 【補足】読み込み不可（undefined）とすべきケース: 親が消えた旧形式の子、孫（深さ 2 は非対応）、
  // 偽装 sourceId 付きの子、不正な live source、自己参照、循環参照、live を親に持つ standalone 子など。
  it.each([
    ORPHAN_ID,
    GRANDCHILD_ID,
    ATTRIBUTED_CHILD_ID,
    MALFORMED_LIVE_ID,
    SELF_ID,
    SELF_STANDALONE_ID,
    ATTRIBUTED_STANDALONE_CHILD_ID,
    CYCLE_A_ID,
    // Readable parent contradicting depth-1 standalone lineage.
    // 読める親が、深さ 1 の standalone 系譜と矛盾するケース。
    STANDALONE_CHILD_OF_LIVE_ID,
    STANDALONE_CYCLE_A_ID,
    STANDALONE_CYCLE_B_ID,
  ])('rejects malformed or ambiguous lineage for %s', async (sessionId) => {
    await expect(
      readLoadableConversationSession(sessionId, store),
    ).resolves.toBeUndefined();
  });

  // 【補足】旧 API 互換のアダプター readLoadableLiveConversationMetadata() は、
  // live と旧形式（プロジェクトに属さない）セッションのメタデータだけを返し、
  // 新形式の explicit standalone 系は undefined にすることを確認する（旧呼び出し側に新種別を漏らさない）。
  it('keeps the compatibility adapter limited to Live and legacy projectless sessions', async () => {
    await expect(
      readLoadableLiveConversationMetadata(LIVE_CHILD_ID, store),
    ).resolves.toEqual(records.get(LIVE_CHILD_ID));
    await expect(
      readLoadableLiveConversationMetadata(LEGACY_ID, store),
    ).resolves.toEqual(records.get(LEGACY_ID));
    await expect(
      readLoadableLiveConversationMetadata(LEGACY_CHILD_ID, store),
    ).resolves.toEqual(records.get(LEGACY_CHILD_ID));
    await expect(
      readLoadableLiveConversationMetadata(EXPLICIT_ID, store),
    ).resolves.toBeUndefined();
    await expect(
      readLoadableLiveConversationMetadata(EXPLICIT_CHILD_ID, store),
    ).resolves.toBeUndefined();
    await expect(
      readLoadableLiveConversationMetadata(LEGACY_CHILD_OF_EXPLICIT_ID, store),
    ).resolves.toBeUndefined();
  });

  it('resolves a conflicted transcript from its active copy', async () => {
    // Both state copies exist (a crash inside archiveSessions leaves that
    // behind): reads use the active copy, matching the CLI resume path.
    // active と archived の両方にコピーが存在する（archiveSessions の途中でクラッシュすると残る）:
    // 読み取りは CLI の再開（resume）経路と同じく active のコピーを使う。
    const conflictedStore: ConversationSessionMetadataStore = {
      async readCreationMetadataIfReadable(_sessionId, state) {
        return state === 'active' ? { sourceType: 'default' } : {};
      },
    };

    await expect(
      readLoadableConversationSession(LEGACY_ID, conflictedStore),
    ).resolves.toMatchObject({ kind: 'standalone', persistence: 'legacy' });
  });

  // 【補足】'../escape' のようなパストラバーサルを含む id は、ストアに一度もアクセスせず拒否されること（reads が 0）。
  it('refuses path-unsafe ids without touching the store', async () => {
    let reads = 0;
    const store: ConversationSessionMetadataStore = {
      async readCreationMetadataIfReadable() {
        reads++;
        return {};
      },
    };

    await expect(
      readLoadableConversationSession('../escape', store),
    ).resolves.toBeUndefined();
    expect(reads).toBe(0);
  });

  // 【補足】Windows の予約デバイス名（CON/NUL/AUX/COM1 など。拡張子付き・大小文字違いも含む）は、
  // ファイルとして開くとデバイスにアクセスしてしまうため、ストアに触れずに拒否されること。
  it.each(['CON', 'nul', 'AUX.txt', 'PRN.', 'COM1', 'lpt9.jsonl'])(
    'refuses Windows device transcript name %s without touching the store',
    async (sessionId) => {
      let reads = 0;
      const deviceStore: ConversationSessionMetadataStore = {
        async readCreationMetadataIfReadable() {
          reads++;
          return {};
        },
      };

      await expect(
        readLoadableConversationSession(sessionId, deviceStore),
      ).resolves.toBeUndefined();
      expect(reads).toBe(0);
    },
  );

  // 【補足】読み取り中に並行するアーカイブ処理で active → archived に移動された場合でも、
  // archived 側の読み取りで見つかることを確認する。
  it('resolves a transcript that a concurrent archive moves mid-read', async () => {
    const movingStore: ConversationSessionMetadataStore = {
      async readCreationMetadataIfReadable(_sessionId, state) {
        // The active copy vanished before the read; the archived copy has it.
        // 読み取り前に active のコピーが消え、archived のコピーにある状況。
        return state === 'archived' ? { sourceType: 'default' } : undefined;
      },
    };

    await expect(
      readLoadableConversationSession(LEGACY_ID, movingStore),
    ).resolves.toMatchObject({ kind: 'standalone', persistence: 'legacy' });
  });

  // 【補足】どちらの場所でも読めない場合は undefined。各関数が active → archived の順に 1 回ずつ探すことも states で確認する。
  it('rejects a transcript whose creation metadata is unreadable', async () => {
    const states: Array<'active' | 'archived'> = [];
    const unreadableStore: ConversationSessionMetadataStore = {
      async readCreationMetadataIfReadable(_sessionId, state) {
        states.push(state);
        return undefined;
      },
    };

    await expect(
      readLoadableConversationSession(LEGACY_ID, unreadableStore),
    ).resolves.toBeUndefined();
    await expect(
      readLoadableLiveConversationMetadata(LEGACY_ID, unreadableStore),
    ).resolves.toBeUndefined();
    expect(states).toEqual(['active', 'archived', 'active', 'archived']);
  });

  // 【補足】アーカイブ済みのセッションは、active で見つからなかった後に 'archived' 指定で読まれることを確認する。
  it('reads archived transcripts with the archived state', async () => {
    const states: Array<'active' | 'archived'> = [];
    const archivedStore: ConversationSessionMetadataStore = {
      async readCreationMetadataIfReadable(sessionId, state) {
        states.push(state);
        return state === 'archived' ? records.get(sessionId) : undefined;
      },
    };

    await expect(
      readLoadableConversationSession(LEGACY_ID, archivedStore),
    ).resolves.toMatchObject({ kind: 'standalone', persistence: 'legacy' });
    expect(states).toEqual(['active', 'archived']);
  });
});
