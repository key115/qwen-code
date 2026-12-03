/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-artifact-persistence.ts の単体テスト。
// セッションのアーティファクト（ツール等が生成したファイル・リンク・HTML プレビューなどの成果物）は、
// トランスクリプト内に「イベント（差分）」と「スナップショット（全状態）」のシステムレコードとして
// イベントソーシング方式で保存される。このテストは主に次を検証する:
//   1. rebuildSessionArtifactSnapshot(): レコード列から現在の状態を再構築（削除・墓標 tombstone・
//      sticky ephemeral・古いイベントのスキップ・未対応バージョン）
//   2. 復元時の正規化: 大きすぎる/危険なメタデータ、プロトタイプ汚染キー、不正な contentRef の除去
//   3. remapSessionArtifactPayloadForFork(): セッションをフォーク（複製）するときの ID 付け替えと、
//      秘密情報を含みうるアーティファクトや固定コンテンツ（pinned）を引き継がないこと
//   4. 受信ペイロードの件数上限（500/1000/800 件）と、要約サイドカー用の artifactCount の扱い
//   5. ジャーナルを正本として扱えるかの判定と、復元対象（restorable）の判定
// 本体は sessionService.ts（復元・フォーク）や acp-bridge の sessionArtifacts.ts から使われる。
import { describe, expect, it } from 'vitest';
import {
  SESSION_ARTIFACT_PERSISTENCE_VERSION,
  getWebPreviewSnapshotId,
  hasDisqualifyingArtifactJournalWarning,
  isRestorablePersistedArtifact,
  normalizeEventPayload,
  normalizeSnapshotPayload,
  rebuildSessionArtifactSnapshot,
  remapSessionArtifactPayloadForFork,
  stableSessionArtifactId,
  selectActiveSideArtifactRecordUuids,
  type PersistedSessionArtifact,
  type SessionArtifactEventRecordPayload,
  type SessionArtifactPersistedChange,
  type SessionArtifactSnapshotRecordPayload,
} from './session-artifact-persistence.js';

// 【補足】V は現在の永続化フォーマットのバージョン、T0 はテストで使う固定時刻。
const V = SESSION_ARTIFACT_PERSISTENCE_VERSION;
const T0 = '2026-07-04T00:00:00.000Z';

// 【補足】永続化されたアーティファクト（既定は外部 URL へのリンク、復元可能 restorable）を作るファクトリ。
// id は stableSessionArtifactId(セッション ID, `url:<URL>`) で決定的に生成される（同じ入力なら同じ ID）。
function artifact(
  sessionId: string,
  url: string,
  overrides: Partial<PersistedSessionArtifact> = {},
): PersistedSessionArtifact {
  return {
    id: stableSessionArtifactId(sessionId, `url:${url}`),
    kind: 'link',
    storage: 'external_url',
    source: 'client',
    status: 'available',
    title: 'Report',
    url,
    retention: 'restorable',
    clientRetained: true,
    createdAt: T0,
    updatedAt: T0,
    persistedAt: T0,
    ...overrides,
  };
}

/** An artifact of `source-session` at `https://example.com/<path>`. （`source-session` に属し、URL が `https://example.com/<path>` のアーティファクト） */
const src = (path: string, overrides?: Partial<PersistedSessionArtifact>) =>
  artifact('source-session', `https://example.com/${path}`, overrides);
/** The id a `src(path)` artifact gets in `forked-session`. （`src(path)` のアーティファクトが `forked-session` で得る ID） */
const forkedId = (path: string) =>
  stableSessionArtifactId('forked-session', `url:https://example.com/${path}`);
/** The fallback forked id for a source id without identity metadata. （識別メタデータ（URL 等）が無い元 ID に対し、フォーク先で使う代替 ID） */
const fallbackId = (sourceId: string) =>
  stableSessionArtifactId('forked-session', `fork:source-session:${sourceId}`);
// 【補足】ピン留め（pinned）時に作られる、管理下のコンテンツコピーへの参照（contentRef）を作る。
const managedCopy = (contentId: string) => ({
  kind: 'managed_copy' as const,
  contentId,
  sha256: 'a'.repeat(64),
  sizeBytes: 12,
  createdAt: T0,
});

/** Payload header; `sec` is the second of `recordedAt`. （ペイロードの共通ヘッダー。`sec` は `recordedAt` の秒の値） */
const hdr = (sequence: number, sec = 0, sessionId = 's1', v: number = V) => ({
  v,
  sessionId,
  sequence,
  recordedAt: `2026-07-04T00:00:0${sec}.000Z`,
});
// 【補足】以下はトランスクリプトのレコードを組み立てる小さなヘルパー群:
//   record: session_artifact_event / session_artifact_snapshot 型のシステムレコード
//   event / snapshotRecord: 連番付きのイベント・スナップショットレコード
//   created / removed: 変更（change）1 件。removed の reason は削除理由（explicit, eviction 等）
const record = (subtype: 'event' | 'snapshot', systemPayload: object) => ({
  type: 'system',
  subtype: `session_artifact_${subtype}`,
  systemPayload,
});
const event = (sequence: number, changes: unknown[], sec = 0) =>
  record('event', { ...hdr(sequence, sec), changes });
const snapshotRecord = (
  sequence: number,
  sec: number,
  artifacts: PersistedSessionArtifact[],
  tombstonedIds: string[] = [],
  v: number = V,
) =>
  record('snapshot', {
    ...hdr(sequence, sec, 's1', v),
    artifacts,
    tombstonedIds,
    stickyEphemeralIds: [],
  });
const created = (a: PersistedSessionArtifact) => ({
  action: 'created' as const,
  artifactId: a.id,
  artifact: a,
});
const removed = (
  a: PersistedSessionArtifact,
  reason: SessionArtifactPersistedChange['reason'],
) => ({ action: 'removed' as const, artifactId: a.id, artifact: a, reason });
/** Rebuilds from one sequence-1 event creating `a`. （`a` を作成する連番 1 のイベント 1 件から再構築する） */
const rebuildCreated = (a: PersistedSessionArtifact, artifactId = a.id) =>
  rebuildSessionArtifactSnapshot([
    event(1, [{ action: 'created', artifactId, artifact: a }]),
  ]);

// 【補足】フォーク用の付け替え処理を、元セッション 'source-session' → 'forked-session' で呼ぶ省略形。
// remappedIds を共有すると、別々のイベントをまたいで同じ ID 対応表を使える。
const forkEvent = (
  sequence: number,
  changes: SessionArtifactPersistedChange[],
  sec = 0,
  remappedIds?: Map<string, string>,
) =>
  remapSessionArtifactPayloadForFork(
    { ...hdr(sequence, sec, 'source-session'), changes },
    'source-session',
    'forked-session',
    remappedIds,
  ) as SessionArtifactEventRecordPayload;
const forkSnapshot = (
  body: Partial<SessionArtifactSnapshotRecordPayload>,
  sequence = 7,
) =>
  remapSessionArtifactPayloadForFork(
    { ...hdr(sequence, 0, 'source-session'), ...body },
    'source-session',
    'forked-session',
  ) as SessionArtifactSnapshotRecordPayload;

// 【補足】selectActiveSideArtifactRecordUuids(): 会話の有効な枝にぶら下がるアーティファクト記録を選ぶ。
// 同じ親を持つ別の付随レコード（ソースのスナップショットやタイトル）が、アーティファクトの
// スナップショットを隠してしまわない（選択から漏れない）ことを確認する。
describe('source snapshots beside artifact history', () => {
  it.each(['session_sources_snapshot', 'custom_title'])(
    'does not let %s hide a restored artifact snapshot',
    (subtype) => {
      expect(
        selectActiveSideArtifactRecordUuids(
          [
            { uuid: 'turn', parentUuid: null, type: 'user' },
            {
              uuid: 'artifact',
              parentUuid: 'turn',
              type: 'system',
              subtype: 'session_artifact_snapshot',
            },
            { uuid: 'metadata', parentUuid: 'turn', type: 'system', subtype },
          ],
          ['turn'],
        ),
      ).toEqual(['artifact']);
    },
  );
});

describe('session artifact persistence records', () => {
  // 【補足】保存済みの Web ページ（web_preview_snapshot）がフォーク時にも引き継がれることを確認する。
  // 後半では、本物の保存スナップショットの条件（tool 由来・ツール名 'artifact'・sha256・managedId と URL の
  // UUID 一致・ローカルの file:/// URL・クエリやフラグメントなし）を 1 つずつ崩し、どれか 1 つでも
  // 外れれば「保存スナップショットではない」として ID が取れず、フォークでも引き継がれないことを確かめる。
  // 偽装したアーティファクトで任意のローカルファイル（/tmp/secret.html 等）を読ませないための防御。
  it('keeps saved webpage versions when forking events and snapshots', () => {
    const uuid = '8c5e8dc7-4d9c-4a52-a703-7391e9b42dad';
    const saved = artifact(
      'source-session',
      `file:///tmp/runtime/artifacts/snapshots/${uuid}/index.html`,
      {
        id: stableSessionArtifactId(
          'source-session',
          `managed:preview-${uuid}`,
        ),
        kind: 'html',
        storage: 'published',
        source: 'tool',
        toolName: 'artifact',
        toolCallId: 'publish-v1',
        managedId: `preview-${uuid}`,
        metadata: {
          artifactType: 'web_preview_snapshot',
          'qwen.published.sha256': 'a'.repeat(64),
        },
      },
    );
    const expected = {
      ...saved,
      id: stableSessionArtifactId('forked-session', `managed:preview-${uuid}`),
    };
    const forkSaved = (a: PersistedSessionArtifact) =>
      forkSnapshot(
        { artifacts: [a], tombstonedIds: [], stickyEphemeralIds: [] },
        1,
      );
    expect(forkEvent(1, [created(saved)]).changes[0]?.artifact).toMatchObject(
      expected,
    );
    expect(forkSaved(saved).artifacts).toEqual([
      expect.objectContaining(expected),
    ]);
    expect(getWebPreviewSnapshotId(saved)).toBe(uuid);

    const invalidOverrides: Array<Partial<PersistedSessionArtifact>> = [
      { source: 'client' },
      { source: 'hook' },
      { toolName: 'record_artifact' },
      { metadata: { artifactType: 'web_preview_snapshot' } },
      { metadata: { ...saved.metadata, 'qwen.published.sha256': 'bad' } },
      { managedId: `preview-${uuid.replace('-4a52-', '-5a52-')}` },
      { url: saved.url?.replace(uuid, '9c5e8dc7-4d9c-4a52-a703-7391e9b42dad') },
      { url: saved.url?.replace('file:///', 'file://remote/') },
      { url: `${saved.url}?q=1` },
      { url: `${saved.url}#fragment` },
      { url: 'file:///tmp/secret.html' },
    ];
    for (const override of invalidOverrides) {
      const invalid = { ...saved, ...override };
      expect(getWebPreviewSnapshotId(invalid)).toBeUndefined();
      expect(forkSaved(invalid).artifacts).toEqual([]);
    }
  });

  // 【補足】ワークスペース内のファイル（document 種別、workspacePath を持つ）がスナップショットから復元できること。
  it('roundtrips persisted document artifacts', () => {
    const document = artifact('s1', 'https://example.com/unused', {
      kind: 'document',
      storage: 'workspace',
      workspacePath: 'reports/q3.xlsx',
      url: undefined,
    });

    const snapshot = rebuildSessionArtifactSnapshot([
      snapshotRecord(1, 0, [document]),
    ]);

    expect(snapshot?.artifacts).toEqual([
      expect.objectContaining({
        kind: 'document',
        storage: 'workspace',
        workspacePath: 'reports/q3.xlsx',
      }),
    ]);
  });

  // 【補足】イベントから再構築すると、ephemeral（一時的）なものは永続対象から外れ、明示的に削除された
  // ものは墓標（tombstonedIds）に残ることを確認する（墓標は「削除済み」を覚えて復活を防ぐため）。
  it('rebuilds durable artifacts and explicit tombstones from event records', () => {
    const first = artifact('s1', 'https://example.com/first');
    const second = artifact('s1', 'https://example.com/second');

    const snapshot = rebuildSessionArtifactSnapshot([
      event(1, [
        created(first),
        created({ ...second, retention: 'ephemeral' }),
      ]),
      event(2, [removed(first, 'explicit')], 1),
    ]);

    expect(snapshot).toMatchObject({
      v: V,
      sessionId: 's1',
      sequence: 2,
      artifacts: [],
      tombstonedIds: [first.id],
      stickyEphemeralIds: [],
      warnings: [],
    });
  });

  // 【補足】ピン留め解除で一時扱いに戻した（unpin_to_ephemeral）アーティファクトは、
  // stickyEphemeralIds（一時扱いを維持する ID 一覧）に入ることを確認する。
  it('rebuilds sticky ephemeral ids from unpin tombstones', () => {
    const pinned = artifact('s1', 'https://example.com/sticky', {
      retention: 'pinned',
    });

    const snapshot = rebuildSessionArtifactSnapshot([
      event(1, [created(pinned)]),
      event(2, [removed(pinned, 'unpin_to_ephemeral')], 1),
    ]);

    expect(snapshot).toMatchObject({
      sequence: 2,
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [pinned.id],
      warnings: [],
    });
  });

  // 【補足】一時扱いの後に追い出し（eviction）で削除されたら、sticky の印も消えることを確認する。
  it('clears sticky ephemeral ids when rebuild sees an eviction tombstone', () => {
    const pinned = artifact('s1', 'https://example.com/sticky', {
      retention: 'pinned',
    });

    const snapshot = rebuildSessionArtifactSnapshot([
      event(1, [removed(pinned, 'unpin_to_ephemeral')]),
      event(2, [removed(pinned, 'eviction')], 1),
    ]);

    expect(snapshot).toMatchObject({
      sequence: 2,
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });
  });

  // 【補足】スナップショットレコードは、それ以前のイベントで作られた状態を丸ごと置き換える。
  it('lets snapshot records replace earlier event state', () => {
    const first = artifact('s1', 'https://example.com/first');
    const second = artifact('s1', 'https://example.com/second');

    const snapshot = rebuildSessionArtifactSnapshot([
      event(1, [created(first)]),
      snapshotRecord(3, 2, [second], [first.id]),
    ]);

    expect(snapshot?.artifacts).toEqual([second]);
    expect(snapshot?.tombstonedIds).toEqual([first.id]);
    expect(snapshot?.sequence).toBe(3);
  });

  // 【補足】最新スナップショットの連番（10）以下のイベント（9）は既に反映済みとみなして適用せず、警告を残す。
  it('skips stale events at or before the latest snapshot sequence', () => {
    const first = artifact('s1', 'https://example.com/first');
    const stale = artifact('s1', 'https://example.com/stale');

    const snapshot = rebuildSessionArtifactSnapshot([
      snapshotRecord(10, 0, [first]),
      event(9, [created(stale)], 1),
    ]);

    expect(snapshot?.artifacts).toEqual([first]);
    expect(snapshot?.warnings).toContain(
      'skipped stale event sequence 9 at or before snapshot sequence 10',
    );
  });

  // 【補足】未対応の将来バージョンのレコードは読み飛ばし、種類ごとに警告を出すこと。
  it('warns when artifact records use an unsupported version', () => {
    const restored = rebuildSessionArtifactSnapshot([
      snapshotRecord(1, 0, [], [], V + 1),
      record('event', { ...hdr(2, 1, 's1', V + 1), changes: [] }),
      snapshotRecord(3, 2, []),
    ]);

    expect(restored?.warnings).toEqual([
      `skipped v${V + 1} snapshot record (expected v${V})`,
      `skipped v${V + 1} event record (expected v${V})`,
    ]);
  });

  // 【補足】大きすぎるメタデータ（5000 文字）は復元時に取り除かれ、警告が出ること。
  it('warns when oversized metadata is stripped during restore', () => {
    const restored = rebuildCreated(
      artifact('s1', 'https://example.com/metadata', {
        metadata: { blob: 'x'.repeat(5000) },
      }),
      'oversized-metadata',
    );

    expect(restored?.warnings).toEqual([
      `skipped oversized metadata for artifact ${stableSessionArtifactId(
        's1',
        'url:https://example.com/metadata',
      )}`,
    ]);
    expect(restored?.artifacts[0]).not.toHaveProperty('metadata');
  });

  // 【補足】__proto__ / constructor / prototype キーを除去すること（プロトタイプ汚染 prototype pollution 対策）。
  // 結果のオブジェクトは通常の Object.prototype を持ち、危険なキーを自身のプロパティとして持たない。
  it('filters prototype metadata keys during restore normalization', () => {
    const restored = rebuildCreated(
      artifact('s1', 'https://example.com/prototype', {
        metadata: JSON.parse(
          '{"__proto__":null,"constructor":"blocked","prototype":"blocked","safe":"ok"}',
        ) as Record<string, string | number | boolean | null>,
      }),
      'prototype-metadata',
    );
    const metadata = restored?.artifacts[0]?.metadata;
    const hasOwn = (key: string) =>
      Object.prototype.hasOwnProperty.call(metadata, key);

    expect(metadata).toEqual({ safe: 'ok' });
    expect(Object.getPrototypeOf(metadata)).toBe(Object.prototype);
    expect(hasOwn('__proto__')).toBe(false);
    expect(hasOwn('constructor')).toBe(false);
    expect(hasOwn('prototype')).toBe(false);
  });

  // 【補足】HTML 風のキー、javascript: URL、ゼロ幅文字など、UI 表示で悪用されうるメタデータを除去する。
  it('filters unsafe persisted metadata during restore normalization', () => {
    const restored = rebuildCreated(
      artifact('s1', 'https://example.com/unsafe-metadata', {
        metadata: {
          safe: 'ok',
          '<script>': 'blocked',
          title: 'javascript:alert(1)',
          hidden: 'zero​width',
        },
      }),
      'unsafe-metadata',
    );

    expect(restored?.artifacts[0]?.metadata).toEqual({ safe: 'ok' });
  });

  // 【補足】パストラバーサル（'../../escape'）を含む不正な contentRef は復元時に捨てる。
  it('drops malformed content refs during restore normalization', () => {
    const snapshot = rebuildCreated(
      artifact('s1', 'https://example.com/pinned', {
        retention: 'pinned',
        contentRef: managedCopy('../../escape'),
      }),
    );

    expect(snapshot?.artifacts[0]).not.toHaveProperty('contentRef');
  });

  // 【補足】実行時だけの警告フィールド（persistenceWarning）は永続化データから復元しない。
  it('drops runtime warning fields during restore normalization', () => {
    const snapshot = rebuildCreated(
      artifact('s1', 'https://example.com/sticky', {
        persistenceWarning: 'sticky_override_active',
      } as Partial<PersistedSessionArtifact>),
    );

    expect(snapshot?.artifacts[0]).not.toHaveProperty('persistenceWarning');
  });

  // 【補足】クライアント ID（clientId、どのクライアントが所有するか）は復元時に保持される。
  // `satisfies` は「型に適合するか検査しつつ、式の型自体は推論結果のまま保つ」TypeScript の演算子。
  it('preserves persisted client ids during restore normalization', () => {
    const snapshot = rebuildCreated({
      ...artifact('s1', 'https://example.com/client-owned'),
      clientId: 'client-a',
    } satisfies PersistedSessionArtifact);

    expect(snapshot?.artifacts[0]).toHaveProperty('clientId', 'client-a');
  });

  // 【補足】ユーザーメタデータが上限（4096 byte）ぎりぎりでも、システムが付けるワークスペースのハッシュ系
  // メタデータ（qwen.workspace.*）は別枠で扱われ、両方とも保持されることを確認する。
  // while ループでペイロードをちょうど上限以下になるまで削っている。
  it('preserves near-limit user metadata with workspace hash metadata', () => {
    const metadata = {
      payload: 'x'.repeat(4096),
      'qwen.workspace.sha256': 'a'.repeat(64),
      'qwen.workspace.mtimeMs': 123,
    };
    while (
      Buffer.byteLength(JSON.stringify({ payload: metadata.payload }), 'utf8') >
      4096
    ) {
      metadata.payload = metadata.payload.slice(0, -1);
    }

    const snapshot = rebuildCreated(
      artifact('s1', 'https://example.com/workspace-budget', {
        storage: 'workspace',
        workspacePath: 'budget.txt',
        url: undefined,
        sizeBytes: 6,
        metadata,
      }),
    );

    expect(snapshot?.artifacts[0]?.metadata).toMatchObject(metadata);
  });

  // 【補足】フォーク時は新しいセッションの ID に付け替え、ピン留めのコンテンツ参照・期限・復元状態・
  // 実行時警告・クライアント ID は引き継がず、retention は 'restorable' に戻すことを確認する。
  it('remaps forked payloads to the new session without carrying pinned content', () => {
    const source = src('report', {
      retention: 'pinned',
      contentRef: managedCopy('content-1'),
      expiresAt: '2026-08-01T00:00:00.000Z',
    });

    const remapped = forkEvent(5, [
      { action: 'updated', artifactId: source.id, artifact: source },
    ]);

    const forked = remapped.changes[0]?.artifact;
    expect(remapped.sessionId).toBe('forked-session');
    expect(forked).toMatchObject({
      id: forkedId('report'),
      retention: 'restorable',
    });
    expect(forked).not.toHaveProperty('contentRef');
    expect(forked).not.toHaveProperty('expiresAt');
    expect(forked).not.toHaveProperty('restoreState');
    expect(forked).not.toHaveProperty('persistenceWarning');
    expect(forked).not.toHaveProperty('clientId');
  });

  // 【補足】アーティファクト情報付きの削除（墓標）変更もフォーク先の ID に付け替えられる。
  it('remaps forked tombstone changes when artifact metadata is present', () => {
    const remapped = forkEvent(6, [
      removed(src('deleted'), 'unpin_to_ephemeral'),
    ]);

    expect(remapped.changes).toEqual([
      expect.objectContaining({
        action: 'removed',
        artifactId: forkedId('deleted'),
        reason: 'unpin_to_ephemeral',
      }),
    ]);
    const forked = remapped.changes[0]?.artifact;
    expect(forked).toMatchObject({
      id: forkedId('deleted'),
      retention: 'restorable',
    });
    expect(forked).not.toHaveProperty('restoreState');
    expect(forked).not.toHaveProperty('persistenceWarning');
    expect(forked).not.toHaveProperty('clientId');
  });

  // 【補足】秘密情報らしきメタデータ（apiKey）を含むアーティファクトは、フォーク時に本体を捨てるが、
  // 「この ID は削除済み」という識別情報だけの墓標は残す（削除済みアイテムの復活を防ぐため）。
  it('drops unsafe forked event artifact payloads but keeps safe identity tombstones', () => {
    const unsafe = src('deleted-unsafe-event', {
      metadata: { apiKey: 'redacted' },
      clientId: 'legacy-owner',
    });

    expect(forkEvent(6, [removed(unsafe, 'explicit')]).changes).toEqual([
      {
        action: 'removed',
        artifactId: forkedId('deleted-unsafe-event'),
        reason: 'explicit',
      },
    ]);
  });

  // 【補足】URL エンコードされた秘密情報（%5F = '_' で access_token を隠したもの）も検出して捨てる。
  it('drops forked event artifact payloads with encoded secret fragments', () => {
    const unsafe = src('report#access%5Ftoken=sk-abcdefghijkl');

    expect(forkEvent(6, [created(unsafe)]).changes).toEqual([]);
  });

  // 【補足】アーティファクト本体を持たない削除変更でも、同じイベント内の作成変更から得た対応で付け替える。
  it('remaps forked tombstone changes that omit artifact metadata', () => {
    const source = src('deleted');

    const remapped = forkEvent(7, [
      created(source),
      { action: 'removed', artifactId: source.id, reason: 'explicit' },
    ]);

    const id = forkedId('deleted');
    expect(remapped.changes).toMatchObject([
      { action: 'created', artifactId: id, artifact: { id } },
      { action: 'removed', artifactId: id, reason: 'explicit' },
    ]);
  });

  // 【補足】識別メタデータが無い更新変更は、代替 ID（fork:source-session:<元 ID> から生成）に付け替える。
  it('remaps forked non-removal changes that omit artifact metadata', () => {
    const sourceId = stableSessionArtifactId(
      'source-session',
      'fork:source-session:metadata-less',
    );

    const remapped = forkEvent(7, [
      { action: 'updated', artifactId: sourceId },
    ]);

    expect(remapped.changes).toEqual([
      { action: 'updated', artifactId: fallbackId(sourceId) },
    ]);
  });

  // 【補足】remappedIds（Map）を共有すれば、別のイベントで作られた ID の対応を後続イベントの削除でも使える。
  it('reuses remapped ids across separate forked event payloads', () => {
    const source = src('deleted-later');
    const remappedIds = new Map<string, string>();

    forkEvent(7, [created(source)], 0, remappedIds);
    const remappedRemove = forkEvent(
      8,
      [{ action: 'removed', artifactId: source.id, reason: 'explicit' }],
      1,
      remappedIds,
    );

    expect(remappedRemove.changes).toEqual([
      {
        action: 'removed',
        artifactId: forkedId('deleted-later'),
        reason: 'explicit',
      },
    ]);
  });

  // 【補足】スナップショットのフォーク: 本体・墓標・sticky 一覧・マーカー（削除や一時化の印となる
  // アーティファクト情報）がすべて新しい ID に付け替えられ、固定コンテンツ等は引き継がれないこと。
  it('remaps forked snapshot payloads and marker state', () => {
    const source = src('snapshot', {
      retention: 'pinned',
      contentRef: managedCopy('content-1'),
      expiresAt: '2026-08-01T00:00:00.000Z',
    });
    const deleted = src('deleted-in-source');
    const sticky = src('ephemeral-in-source');

    const remapped = forkSnapshot({
      artifacts: [source],
      tombstonedIds: [source.id, deleted.id],
      stickyEphemeralIds: [source.id, sticky.id],
      markerArtifacts: [deleted, sticky],
    });
    const forkedSourceId = forkedId('snapshot');
    const forkedDeletedId = forkedId('deleted-in-source');
    const forkedStickyId = forkedId('ephemeral-in-source');

    expect(remapped.sessionId).toBe('forked-session');
    expect(remapped.tombstonedIds).toEqual([forkedSourceId, forkedDeletedId]);
    expect(remapped.stickyEphemeralIds).toEqual([
      forkedSourceId,
      forkedStickyId,
    ]);
    expect(remapped.markerArtifacts).toEqual([
      expect.objectContaining({ id: forkedDeletedId }),
      expect.objectContaining({ id: forkedStickyId }),
    ]);
    expect(remapped.artifacts[0]).toMatchObject({
      id: forkedSourceId,
      retention: 'restorable',
    });
    expect(remapped.artifacts[0]).not.toHaveProperty('contentRef');
    expect(remapped.artifacts[0]).not.toHaveProperty('expiresAt');
    expect(remapped.artifacts[0]).not.toHaveProperty('restoreState');
    expect(remapped.artifacts[0]).not.toHaveProperty('persistenceWarning');
  });

  // 【補足】スナップショットのマーカーでも、危険なものは本体を捨て、墓標の ID だけは残す。
  it('drops unsafe snapshot marker artifacts but keeps safe identity tombstones', () => {
    const unsafe = src('deleted-unsafe', { metadata: { apiKey: 'redacted' } });
    const safe = src('deleted-safe', { metadata: { label: 'safe' } });

    const remapped = forkSnapshot({
      artifacts: [],
      tombstonedIds: [unsafe.id, safe.id],
      markerArtifacts: [unsafe, safe],
    });

    expect(remapped.tombstonedIds).toEqual([
      forkedId('deleted-unsafe'),
      forkedId('deleted-safe'),
    ]);
    expect(remapped.markerArtifacts).toEqual([
      expect.objectContaining({
        id: forkedId('deleted-safe'),
        metadata: { label: 'safe' },
      }),
    ]);
  });

  // 【補足】識別メタデータの無いマーカー ID は代替 ID に付け替えられ、markerArtifacts は作られない。
  it('falls back for snapshot marker ids without identity metadata', () => {
    const remapped = forkSnapshot({
      artifacts: [],
      tombstonedIds: ['deleted-in-source'],
      stickyEphemeralIds: ['ephemeral-in-source'],
    });

    expect(remapped.tombstonedIds).toEqual([fallbackId('deleted-in-source')]);
    expect(remapped.stickyEphemeralIds).toEqual([
      fallbackId('ephemeral-in-source'),
    ]);
    expect(remapped.markerArtifacts).toBeUndefined();
  });

  // 【補足】ID の付け替えに使われなかった（対応の取れない）元のマーカーはフォーク先に残さない。
  it('does not keep unremapped source marker artifacts in forked snapshots', () => {
    const remapped = forkSnapshot({
      artifacts: [],
      tombstonedIds: ['deleted-in-source'],
      stickyEphemeralIds: [],
      markerArtifacts: [src('stale-marker')],
    });

    expect(remapped.markerArtifacts).toBeUndefined();
  });

  // 【補足】受信スナップショットの件数上限: アーティファクト 500 件、マーカー 1000 件、sticky ID 500 件に
  // 切り詰める。sticky は先頭を捨てて末尾（新しい側）を残すため、先頭が 'sticky-1' になる。
  // 巨大・悪意あるレコードによるメモリ消費を抑えるため。
  it('normalizes inbound snapshot payloads with bounded artifacts and sticky ids', () => {
    const warnings: string[] = [];
    const artifacts = (length: number, prefix = '') =>
      Array.from({ length }, (_, index) =>
        artifact('session-A', `https://example.com/${prefix}${index}`),
      );
    const snapshot = normalizeSnapshotPayload(
      {
        ...hdr(1, 0, 'session-A'),
        artifacts: artifacts(501),
        markerArtifacts: artifacts(1001, 'marker-'),
        stickyEphemeralIds: Array.from(
          { length: 501 },
          (_, index) => `sticky-${index}`,
        ),
      },
      warnings,
    );

    expect(snapshot?.artifacts).toHaveLength(500);
    expect(snapshot?.markerArtifacts).toHaveLength(1000);
    expect(snapshot?.stickyEphemeralIds).toHaveLength(500);
    expect(snapshot?.stickyEphemeralIds?.[0]).toBe('sticky-1');
    expect(warnings).toContain('snapshot artifact list truncated to 500');
    expect(warnings).toContain(
      'snapshot marker artifact list truncated to 1000',
    );
  });

  // 【補足】受信イベントの変更件数は 800 件に切り詰め、警告を残す。
  it('normalizes inbound event payloads with bounded changes', () => {
    const warnings: string[] = [];
    const changes = Array.from({ length: 801 }, (_, index) =>
      created(artifact('session-A', `https://example.com/event-${index}`)),
    );

    const normalized = normalizeEventPayload(
      { ...hdr(1, 0, 'session-A'), changes },
      warnings,
    );

    expect(normalized?.changes).toHaveLength(800);
    expect(warnings).toContain('event change list truncated to 800');
  });

  // 【補足】artifacts 配列の無いスナップショットは undefined（無効）、artifactId の無い変更は除外され、
  // それぞれ警告が記録されること。
  it('warns when inbound artifact payloads are malformed', () => {
    const warnings: string[] = [];

    expect(normalizeSnapshotPayload({ v: V }, warnings)).toBeUndefined();
    expect(
      normalizeEventPayload(
        { ...hdr(1, 0, 'session-A'), changes: [{ action: 'created' }] },
        warnings,
      )?.changes,
    ).toEqual([]);

    expect(warnings).toContain(
      'skipped snapshot record without artifacts array',
    );
    expect(warnings).toContain('skipped artifact change without artifactId');
  });

  // 【補足】200 文字を超える ID は墓標・sticky 一覧から除外する。
  it('drops overlong persisted string array items', () => {
    const snapshot = normalizeSnapshotPayload(
      {
        ...hdr(1, 0, 'session-A'),
        artifacts: [],
        tombstonedIds: ['deleted', 'x'.repeat(201)],
        stickyEphemeralIds: ['sticky', 'y'.repeat(201)],
      },
      [],
    );

    expect(snapshot?.tombstonedIds).toEqual(['deleted']);
    expect(snapshot?.stickyEphemeralIds).toEqual(['sticky']);
  });

  // 【補足】長すぎるタイトルのアーティファクトは丸ごと除外し、システム予約メタデータ（qwen.*）が
  // 不正な形式なら取り除く（ユーザーの keep: true は残る）。
  it('drops unsafe persisted metadata and overlong string fields', () => {
    const warnings: string[] = [];
    const normalized = normalizeSnapshotPayload(
      {
        ...hdr(1, 0, 'session-A'),
        artifacts: [
          {
            ...artifact('session-A', 'https://example.com/metadata'),
            title: 'x'.repeat(201),
          },
          {
            ...artifact('session-A', 'https://example.com/metadata-2'),
            metadata: {
              'qwen.workspace.sha256': 'not-a-sha',
              'qwen.workspace.mtimeMs': '123',
              'qwen.workspace.sizeBytes': -1,
              'qwen.published.sha256': 'not-a-sha',
              keep: true,
            },
          },
        ],
      },
      warnings,
    );

    expect(normalized?.artifacts).toHaveLength(1);
    expect(normalized?.artifacts[0]?.metadata).toEqual({ keep: true });
    expect(warnings).toContain('skipped artifact without id/title');
  });
});

// 【補足】イベントペイロードの artifactCount（要約サイドカー session-artifact-summary-sidecar.ts 用の
// 「復元可能なアーティファクト数」のヒント）の扱いを検証するグループ。
describe('event payload artifact count (summary sidecar hint)', () => {
  // 【補足】正しい件数はそのまま残り、警告は出ない。
  it('preserves a valid restorable count without warnings', () => {
    const warnings: string[] = [];
    const normalized = normalizeEventPayload(
      { ...hdr(1, 0, 'session-A'), changes: [], artifactCount: 3 },
      warnings,
    );
    expect(normalized?.artifactCount).toBe(3);
    expect(warnings).toEqual([]);
  });

  // 【補足】0（全アーティファクト削除後）も有効な件数として保持される。
  it('preserves a zero count (all artifacts removed)', () => {
    const normalized = normalizeEventPayload(
      { ...hdr(1, 0, 'session-A'), changes: [], artifactCount: 0 },
      [],
    );
    expect(normalized?.artifactCount).toBe(0);
  });

  // 【補足】件数を持たない古いレコードでも、レコード自体は有効のまま件数だけ undefined になる。
  it('omits the count when absent (older records)', () => {
    const normalized = normalizeEventPayload(
      { ...hdr(1, 0, 'session-A'), changes: [] },
      [],
    );
    expect(normalized).toBeDefined();
    expect(normalized?.artifactCount).toBeUndefined();
  });

  // 【補足】不正な件数は警告なしで静かに捨て、レコード自体は無効にしない（ヒントにすぎないため）。
  it.each([-1, 1.5, '3', null, Number.NaN, Number.POSITIVE_INFINITY])(
    'silently drops malformed count %p without invalidating the record',
    (bad) => {
      const warnings: string[] = [];
      const normalized = normalizeEventPayload(
        { ...hdr(1, 0, 'session-A'), changes: [], artifactCount: bad },
        warnings,
      );
      expect(normalized).toBeDefined();
      expect(normalized?.artifactCount).toBeUndefined();
      expect(warnings).toEqual([]);
    },
  );

  // 【補足】フォーク時は元セッションの件数を引き継がない（フォーク先では安全でない項目が落ちて件数が変わりうるため）。
  it('strips the source count when remapping an event for fork', () => {
    const remapped = remapSessionArtifactPayloadForFork(
      {
        ...hdr(1, 0, 'source-session'),
        changes: [created(src('counted'))],
        artifactCount: 5,
      },
      'source-session',
      'forked-session',
    ) as SessionArtifactEventRecordPayload;
    expect(remapped.sessionId).toBe('forked-session');
    expect(remapped.changes).toHaveLength(1);
    expect(remapped.artifactCount).toBeUndefined();
  });
});

// 【補足】ジャーナル（トランスクリプト内のアーティファクト記録）を正本として信頼できるかの判定と、
// どのアーティファクトを「復元可能」と数えるかの判定を検証するグループ。
describe('journal authority and restorable-set predicates', () => {
  // 【補足】変更（change）単位の破損警告はジャーナル全体を不適格（disqualifying）にするが、
  // 個々のアーティファクトの読み飛ばしは許容範囲として扱う。
  it('classifies change-level damage as disqualifying, per-artifact skips as tolerated', () => {
    expect(
      hasDisqualifyingArtifactJournalWarning([
        'skipped malformed artifact change',
      ]),
    ).toBe(true);
    expect(
      hasDisqualifyingArtifactJournalWarning([
        'skipped artifact change with invalid action',
      ]),
    ).toBe(true);
    expect(
      hasDisqualifyingArtifactJournalWarning([
        'skipped malformed artifact abc123',
      ]),
    ).toBe(false);
    expect(
      hasDisqualifyingArtifactJournalWarning([
        'skipped oversized metadata for artifact abc123',
      ]),
    ).toBe(false);
    expect(
      hasDisqualifyingArtifactJournalWarning([
        'skipped artifact without id/title',
      ]),
    ).toBe(false);
    expect(hasDisqualifyingArtifactJournalWarning([])).toBe(false);
  });

  // 【補足】isRestorablePersistedArtifact(): published ストレージの file:// ロケータは、本物の
  // Web プレビュースナップショット以外はすべて復元不可とする。通常の外部リンクは復元可、
  // ephemeral（一時的）なものは復元不可。
  it('drops non-snapshot published file locators but keeps real preview snapshots', () => {
    const sessionId = 'predicate-session';
    const base = {
      retention: 'restorable',
      status: 'available',
      clientRetained: true,
      createdAt: T0,
      updatedAt: T0,
    } as const;
    const legacyUrl = 'file:///tmp/legacy/index.html';
    const legacy: PersistedSessionArtifact = {
      ...base,
      id: stableSessionArtifactId(sessionId, `url:${legacyUrl}`),
      kind: 'html',
      storage: 'published',
      source: 'client',
      title: 'Legacy',
      url: legacyUrl,
    };
    expect(isRestorablePersistedArtifact(legacy)).toBe(false);
    // The bridge refuses EVERY non-snapshot published file locator on
    // restore, whatever its kind or id — a narrower seed rule would flip
    // the row's count between the seed and the next durable event stamp.
    // 日本語
    // ブリッジは復元時、種類や ID に関係なく「スナップショットではない published ファイルロケータ」を
    // すべて拒否する。ここ（シード時）の規則をそれより狭くすると、シード時と次の永続イベントの記録時とで
    // 一覧行の件数が食い違ってしまう。
    expect(
      isRestorablePersistedArtifact({
        ...legacy,
        kind: 'link',
        title: 'Legacy link',
        url: 'file:///tmp/legacy/report.pdf',
      }),
    ).toBe(false);
    expect(
      isRestorablePersistedArtifact({
        ...legacy,
        id: 'pre-stable-id-scheme',
      }),
    ).toBe(false);
    const previewId = '8c5e8dc7-4d9c-4a52-a703-7391e9b42dad';
    const preview: PersistedSessionArtifact = {
      ...base,
      id: stableSessionArtifactId(sessionId, `managed:preview-${previewId}`),
      kind: 'html',
      storage: 'published',
      source: 'tool',
      toolName: 'artifact',
      title: 'Preview',
      managedId: `preview-${previewId}`,
      url: `file:///tmp/p/artifacts/snapshots/${previewId}/index.html`,
      metadata: {
        artifactType: 'web_preview_snapshot',
        'qwen.published.sha256': 'a'.repeat(64),
      },
    };
    expect(isRestorablePersistedArtifact(preview)).toBe(true);
    const link: PersistedSessionArtifact = {
      ...base,
      id: stableSessionArtifactId(sessionId, 'url:https://example.com/x'),
      kind: 'link',
      storage: 'external_url',
      source: 'client',
      title: 'Link',
      url: 'https://example.com/x',
    };
    expect(isRestorablePersistedArtifact(link)).toBe(true);
    expect(
      isRestorablePersistedArtifact({
        ...link,
        retention: 'ephemeral',
      }),
    ).toBe(false);
  });
});
