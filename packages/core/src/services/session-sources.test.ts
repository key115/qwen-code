/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-sources.ts（セッションに紐づく「参照ソース」= ワークスペース内ファイル・
// 添付ファイル・URL の一覧）の単体テスト。主に次を検証する:
// - 入力の正規化と厳格な検証（パストラバーサル、危険な URL、制御文字、長さ上限など）
// - SessionSourceService の直列化・件数上限・永続化失敗時の整合性・再起動後の復元
// - restoreSessionSources() が壊れた/未来バージョンのスナップショットを「利用不可」と扱うこと
// - フォーク時のコピー（copyFrom）での ID 再生成と、別ワークスペースへの持ち込み制限
// 永続化（persist/load）と通知（notify）は vi.fn() のモックで、本番では acpAgent.ts の
// bindSessionSourceService() がトランスクリプト追記・クライアント通知に配線している。
import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import {
  SessionSourceService,
  restoreSessionSources,
  validateSessionSourceInput,
  type SessionSourcesSnapshot,
} from './session-sources.js';

// 【補足】テスト入力を作る小さなファクトリ。file() はワークスペース内ファイル、link() は URL のソース。
// 引数を省略するとデフォルト値が使われる（TS のデフォルト引数。Java のオーバーロードの代わり）。
const file = (workspacePath = 'docs/requirements.md') => ({
  title: 'Requirements',
  locator: { type: 'workspace_file', workspacePath },
});
const link = (url = 'https://example.com/doc#one') => ({
  title: 'Reference',
  locator: { type: 'url', url },
});

// 【補足】SessionSourceService をモック依存込みで組み立てるヘルパー。
// - persist: 渡されたスナップショットを structuredClone（深いコピー）して `stored` に保存する
//   =「ディスクに書いた」ことの代わり。コピーするのは、サービス側が後でオブジェクトを変えても影響を受けないため。
// - load: `stored` を返す =「トランスクリプトから復元」の代わり。
// - notify: クライアントへの変更通知のモック。
// - restart: 同じ persist/load を共有する新しいサービスを作り、「プロセス再起動後」を再現する。
function fixture(
  sessionId = 'session',
  workspaceCwd = path.resolve('/workspace'),
) {
  let stored: SessionSourcesSnapshot | undefined;
  const persist = vi.fn(async (snapshot: SessionSourcesSnapshot) => {
    stored = structuredClone(snapshot);
  });
  const notify = vi.fn(async () => undefined);
  const load = vi.fn(async () => ({ sourcesSnapshot: stored }));
  const service = new SessionSourceService({
    sessionId,
    workspaceCwd: () => workspaceCwd,
    persist,
    notify,
    load,
  });
  const restart = () =>
    new SessionSourceService({
      sessionId,
      workspaceCwd: () => workspaceCwd,
      persist,
      notify,
      load,
    });
  return { service, persist, notify, load, restart };
}

describe('session sources', () => {
  // 【補足】パス区切り `\`、`./`、`../` を含む相対パスが「字句的に（ファイルシステムを見ずに）」
  // docs/requirements.md に正規化され、同じファイルの再登録は 'unchanged'（永続化もしない）になることを確認する。
  // URL はフラグメント（#one / #two）が違えば別ソース扱い。URL ソースは workspaceCwd を持たない。
  // persist が 3 回（file 1 回 + link 2 回）だけ呼ばれることで、unchanged 時に書き込まないことも確かめている。
  it('normalizes relative files lexically and keeps distinct URL fragments', async () => {
    const { service, persist } = fixture();
    const first = await service.upsert(
      file('docs\\./draft/../requirements.md'),
    );
    const retry = await service.upsert(file());
    expect(retry).toEqual({
      revision: 1,
      source: first.source,
      change: 'unchanged',
    });
    expect(first.source).toMatchObject({
      workspaceCwd: path.resolve('/workspace'),
      locator: { workspacePath: 'docs/requirements.md' },
    });
    const one = await service.upsert(link());
    const two = await service.upsert(link('https://example.com/doc#two'));
    expect(one.source.id).not.toBe(two.source.id);
    expect(one.source).not.toHaveProperty('workspaceCwd');
    expect(persist).toHaveBeenCalledTimes(3);
  });

  // 【補足】ファイル名前後の空白はトリムしない（実在しうるファイル名を勝手に変えないため）。
  // ' report.md ' と 'report.md' は別ソースになる。
  it('preserves significant whitespace in workspace filenames', async () => {
    const { service } = fixture();
    const spaced = await service.upsert(file(' report.md '));
    const plain = await service.upsert(file('report.md'));
    expect(spaced.source.locator).toEqual({
      type: 'workspace_file',
      workspacePath: ' report.md ',
    });
    expect(spaced.source.id).not.toBe(plain.source.id);
  });

  // 【補足】同じ locator（同じ ID）でのメタデータ更新では id・createdAt・並び順を維持する。
  // description は「省略 = 既存値を維持」「空文字 = 消去」と意味が異なる点を検証している。
  // 値が変わらない upsert は 'unchanged' で revision も増えない。
  it('keeps identity, creation time and order on metadata edits; omitted description preserves and empty clears', async () => {
    const { service } = fixture();
    const created = await service.upsert({ ...file(), description: 'Details' });
    const changed = await service.upsert({ ...file(), title: 'Updated' });
    expect(changed.source).toMatchObject({
      id: created.source.id,
      createdAt: created.source.createdAt,
      description: 'Details',
    });
    expect(changed.change).toBe('updated');
    const cleared = await service.upsert({
      ...file(),
      title: 'Updated',
      description: '',
    });
    expect(cleared.source.description).toBe('');
    expect(cleared.revision).toBe(3);
    expect((await service.upsert({ ...file(), title: 'Updated' })).change).toBe(
      'unchanged',
    );
  });

  // 【補足】非 ASCII 文字はパーセントエンコードで長くなる（'文' は 9 文字になる）。正規化後に 2048 文字を超えた場合、
  // 「認証情報入り URL」などの別エラーではなく、長さ超過専用のメッセージになることを確認する。
  it('reports normalized URL length overflow separately from invalid credentials', () => {
    expect(() =>
      validateSessionSourceInput(
        link(`https://example.com/${'文'.repeat(230)}`),
      ),
    ).toThrow(
      'Source URL is too long (maximum 2048 characters after normalization)',
    );
  });

  // 【補足】it.each は表形式テスト（Java の JUnit @ParameterizedTest 相当）。各入力が invalid_source で拒否され、
  // しかも persist が一度も呼ばれない（不正データを保存しない）ことを確認する。対象は:
  // 余分なプロパティ、空白だけ/改行/ゼロ幅文字（​）入りのタイトル、右から左への上書き文字（‮、
  // ファイル名の偽装に使われる）、絶対パス・Windows ドライブパス・ワークスペース外への `..`、NUL 文字、
  // file:// / ユーザー名パスワード入り / javascript: の URL、locator の余分なキー、attachmentId 欠落、
  // 各種の長さ上限超過。`%j` はテスト名に入力を JSON で埋め込む書式指定子。
  it.each([
    { ...file(), extra: true },
    { ...file(), title: ' ' },
    { ...file(), title: 'a\nb' },
    { ...file(), title: 'a\u200bb' },
    file('docs\u202esecret.md'),
    file('/absolute'),
    file('C:\\absolute'),
    file('../../outside'),
    file('..'),
    file('a\0b'),
    link('file:///etc/passwd'),
    link('https://user:secret@example.com'),
    link('javascript:alert(1)'),
    {
      ...file(),
      locator: {
        type: 'workspace_file',
        workspacePath: 'a',
        url: 'https://example.com',
      },
    },
    { ...file(), locator: { type: 'attachment' } },
    { ...file(), title: 'x'.repeat(201) },
    { ...file(), description: 'x'.repeat(1001) },
    file('x'.repeat(501)),
    link(`https://example.com/${'x'.repeat(2048)}`),
  ])('rejects invalid metadata without persistence: %j', async (input) => {
    const { service, persist } = fixture();
    await expect(service.upsert(input)).rejects.toMatchObject({
      code: 'invalid_source',
    });
    expect(persist).not.toHaveBeenCalled();
  });

  // 【補足】200 件の upsert を Promise.all で同時に投げても、内部の serial()（Promise チェーンによる直列化）で
  // 1 件ずつ処理され revision が 200 になることを確認する。201 件目の「新規作成」は source_limit_reached で拒否されるが、
  // 既存ソースの「更新」は上限に関係なく通る。
  it('serializes concurrent tool/client writes and limits creation without blocking updates', async () => {
    const { service, persist } = fixture();
    await Promise.all(
      Array.from({ length: 200 }, (_, n) => service.upsert(file(`file-${n}`))),
    );
    expect((await service.list()).revision).toBe(200);
    await expect(service.upsert(file('overflow'))).rejects.toMatchObject({
      code: 'source_limit_reached',
    });
    expect(
      (await service.upsert({ ...file('file-0'), title: 'Changed' })).revision,
    ).toBe(201);
    expect(persist).toHaveBeenCalledTimes(201);
  });

  // 【補足】永続化に失敗した変更は「公開」されない（notify も呼ばれず、list も古い状態のまま）ことを確認する。
  // 失敗後サービスは loaded=false に戻り、次の操作で load() し直す（load 呼び出しが 2 回になる）。
  // ディスクに書けたかどうか分からない状態を、再ロードで実際の保存内容に合わせて修復してからリトライする設計。
  it('publishes only after acknowledged persistence, then repairs an uncertain append before retry', async () => {
    const { service, persist, load, notify } = fixture();
    const first = await service.upsert(file());
    persist.mockRejectedValueOnce(new Error('disk failure'));
    await expect(service.remove(first.source.id)).rejects.toMatchObject({
      code: 'source_persistence_unavailable',
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await service.list()).toEqual({
      revision: 1,
      sources: [first.source],
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(await service.remove(first.source.id)).toEqual({
      revision: 2,
      removed: true,
    });
  });

  // 【補足】「書き込みは成功したが応答（ack）が失われた」ケース。persist は実際に保存してから例外を投げる。
  // 呼び出し側は失敗と受け取ってリトライするが、サービスは再ロードで保存済みの状態を知るため、
  // リトライは 'unchanged' となり、二重書き込み（persist 2 回目）は起きない（冪等なリトライ）。
  it('recovers an acknowledged-unknown append before an idempotent retry', async () => {
    const { service, persist } = fixture();
    // 【補足】getMockImplementation() で fixture の元の実装（stored への保存）を取り出し、1 回だけ包み直している。
    // 末尾の `!` は非 null アサーション（undefined でないと開発者が保証する TS 構文）。
    const write = persist.getMockImplementation()!;
    persist.mockImplementationOnce(async (snapshot) => {
      await write(snapshot);
      throw new Error('ack lost');
    });
    await expect(service.upsert(file())).rejects.toMatchObject({
      code: 'source_persistence_unavailable',
    });
    const retry = await service.upsert(file());
    expect(retry).toMatchObject({ revision: 1, change: 'unchanged' });
    expect(persist).toHaveBeenCalledOnce();
  });

  // 【補足】削除後に再起動しても削除済みソースが復活しないこと（削除も revision 2 のスナップショットとして保存される）、
  // 既に存在しない ID の削除は removed: false で、スナップショットを余計に追記しないことを確認する。
  it('does not resurrect removed sources after restart or append duplicate delete snapshots', async () => {
    const { service, restart, persist } = fixture();
    const created = await service.upsert(file());
    await service.remove(created.source.id);
    expect(await restart().list()).toEqual({ revision: 2, sources: [] });
    expect(await service.remove(created.source.id)).toEqual({
      revision: 2,
      removed: false,
    });
    expect(persist).toHaveBeenCalledTimes(2);
  });

  // 【補足】通知（notify）の失敗は無視される。変更自体は永続化済みなので、再起動後も結果が残っていることを確認する。
  // 通知はクライアント UI 更新のための補助で、失敗しても操作を失敗扱いにしない設計。
  it('ignores notification delivery failure after a committed mutation', async () => {
    const { service, notify, restart } = fixture();
    notify.mockRejectedValueOnce(new Error('disconnected'));
    const result = await service.upsert(file());
    expect((await restart().list()).sources).toEqual([result.source]);
  });

  // 【補足】トランスクリプト上の「最後の」スナップショットが未来バージョン（version 2）や不正な中身の場合、
  // 1 つ前の正常なスナップショットに戻すのではなく「利用不可（sourcesUnavailable）」とする。
  // 古いデータに戻すと、ユーザーが削除したソースが復活するなどの誤りになるため。
  // 利用不可状態のサービスでは upsert も source_persistence_unavailable で拒否される（上書きで情報を失わないため）。
  it('never restores an older snapshot when the last one is malformed or from a future version', async () => {
    const { service, persist } = fixture();
    await service.upsert(file());
    const record = {
      type: 'system',
      subtype: 'session_sources_snapshot',
      systemPayload: persist.mock.calls[0][0],
    };
    for (const systemPayload of [
      { version: 2, revision: 2, sources: [] },
      { version: 1, revision: 2, sources: [{}] },
    ]) {
      const state = restoreSessionSources(
        [record, { ...record, systemPayload }],
        'session',
      );
      expect(state).toEqual({ sourcesUnavailable: true });
      const unavailable = new SessionSourceService({
        sessionId: 'session',
        workspaceCwd: () => '/workspace',
        load: async () => state,
        persist,
      });
      await expect(unavailable.upsert(file())).rejects.toMatchObject({
        code: 'source_persistence_unavailable',
      });
    }
  });

  // 【補足】セッションのフォーク時の copyFrom() を検証する。
  // - 同じワークスペースへのコピー: 3 件すべてコピーされるが、ID はコピー先セッション ID から再計算される（別 ID）。
  //   添付ファイルは引数で渡した既知の attachmentId（'upload-1'）に対応づけられる。
  // - 別ワークスペース（/different）へのコピー: ワークスペースファイルは相対パスの基準が変わるため、
  //   未知の添付ファイルは参照先がないため、どちらも除外され警告が 2 件出る。URL（link）だけが残る。
  it('regenerates fork IDs, maps known attachment IDs, and omits cross-workspace references', async () => {
    const parent = fixture();
    const original = await parent.service.upsert(file());
    await parent.service.upsert(link());
    await parent.service.upsert({
      title: 'Uploaded',
      locator: { type: 'attachment', attachmentId: 'upload-1' },
    });
    const list = (await parent.service.list()).sources;
    const same = fixture('same');
    expect(await same.service.copyFrom(list, ['upload-1'])).toEqual({
      warnings: [],
    });
    const copied = (await same.service.list()).sources;
    expect(copied).toHaveLength(3);
    expect(
      copied.find((source) => source.title === original.source.title)?.id,
    ).not.toBe(original.source.id);
    const other = fixture('other', '/different');
    expect((await other.service.copyFrom(list, [])).warnings).toHaveLength(2);
    expect(
      (await other.service.list()).sources.map((source) => source.kind),
    ).toEqual(['link']);
  });

  // 【補足】upsert/list の戻り値を書き換えても内部状態に影響しない（内部で深いコピーを返している）ことを確認する。
  it('does not expose mutable source records to callers', async () => {
    const { service } = fixture();
    const created = await service.upsert(file());
    created.source.title = 'tampered';
    const list = await service.list();
    list.sources.length = 0;
    expect((await service.list()).sources[0]?.title).toBe('Requirements');
  });

  // 【補足】添付ファイルは ID のメタデータとしてだけ検証され、ファイル読み込みや URL 取得は行わない。
  // タイトルの前後空白はトリムされる。
  it('validates attachments as metadata without file reads or URL fetches', () => {
    expect(
      validateSessionSourceInput({
        title: ' Attachment ',
        locator: { type: 'attachment', attachmentId: 'upload-1' },
      }),
    ).toEqual({
      title: 'Attachment',
      locator: { type: 'attachment', attachmentId: 'upload-1' },
    });
  });
});
