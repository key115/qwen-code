/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs, {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRecord } from './chatRecordingService.js';
import { SessionService } from './sessionService.js';
import {
  stableSessionArtifactId,
  type PersistedSessionArtifact,
} from './session-artifact-persistence.js';
import {
  readSessionArtifactSummarySidecar,
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from './session-artifact-summary-sidecar.js';

// 【補足】このファイルの役割: SessionService（sessionService.ts）が、アーティファクト件数のサイドカー
// `<sessionId>.artifacts.json`（session-artifact-summary-sidecar.ts）を正しく保守するかの結合テスト。
// アーティファクト（artifact）とは、セッション中に作られたリンクやファイルなどの成果物で、その作成・削除は
// トランスクリプト（`<sessionId>.jsonl`）内の `session_artifact_event` レコード（＝ジャーナル）に記録される。
// サイドカーは「復元可能なアーティファクト数」の派生キャッシュで、セッション一覧
// （packages/cli/src/serve/server/session-list.ts）がジャーナル全体を読まずに件数を表示するために使う。
// 正本はあくまでジャーナルなので、テストの中心は次の 2 点:
// 1. 初期化（seed）: 旧セッションやフォークを初めて開いたときに、ジャーナルから件数を書き込む。
//    経路（funnel）は 2 つある — CLI の loadSession() と、daemon / ACP の readRestoreProjection()。
// 2. 拒否: 読み取りが不完全・履歴チェーンに欠落（gap）・ジャーナル破損など「信頼できない読み取り」からは、
//    正しい既存の件数を上書きしない（過少件数を公開しない）。
// 他に、アーカイブ/アーカイブ解除/削除での移動・削除、競合解決時の扱い、ライブラリからのアーティファクト
// 削除（removeSessionArtifact(s)ForLibrary）後の再集計、トランスクリプトのサイズ上限も検証する。
// テストはすべて一時ディレクトリ上の実ファイルを使う。

const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

// 【補足】URL リンク型のアーティファクト 1 件を作るファクトリ。id は stableSessionArtifactId() で
// セッション ID と URL から決定的に生成されるので、同じ URL なら毎回同じ id になる。
// storage: 'external_url' / retention: 'restorable' は「復元可能」として件数に数えられる形。
function persistedArtifact(url: string): PersistedSessionArtifact {
  return {
    id: stableSessionArtifactId(SESSION_ID, `url:${url}`),
    kind: 'link',
    storage: 'external_url',
    source: 'client',
    status: 'available',
    title: url,
    url,
    retention: 'restorable',
    clientRetained: true,
    createdAt: '2026-11-17T00:00:00.000Z',
    updatedAt: '2026-11-17T00:00:00.000Z',
  };
}

describe('SessionService - artifact summary sidecar', () => {
  let root: string;
  let service: SessionService;
  let transcriptPath: string;
  let sidecarPath: string;
  let archivedSidecarPath: string;

  // 【補足】会話の起点となるユーザーメッセージのレコード（uuid: 'user-1'）。cwd に root を入れるのは、
  // SessionService が「このプロジェクトのセッションか」を cwd で判定するため。
  const userRecord = (): ChatRecord => ({
    uuid: 'user-1',
    parentUuid: null,
    sessionId: SESSION_ID,
    timestamp: '2026-11-17T00:00:00.000Z',
    type: 'user',
    cwd: root,
    version: '1.0.0',
    message: { role: 'user', parts: [{ text: 'seed prompt' }] },
  });

  // 【補足】ジャーナルの 1 イベント（system レコード、subtype 'session_artifact_event'）を作る。
  // 渡したアーティファクトすべてを action: 'created' として記録する。parentUuid 'user-1' で
  // 会話チェーン（親子関係）に繋がり、sequence はイベントの通し番号。
  const artifactEventRecord = (
    artifacts: PersistedSessionArtifact[],
    sequence = 1,
  ): ChatRecord => ({
    uuid: `artifact-event-${sequence}`,
    parentUuid: 'user-1',
    sessionId: SESSION_ID,
    timestamp: '2026-11-17T00:00:01.000Z',
    type: 'system',
    subtype: 'session_artifact_event',
    cwd: root,
    version: '1.0.0',
    systemPayload: {
      v: 2,
      sessionId: SESSION_ID,
      sequence,
      recordedAt: '2026-11-17T00:00:01.000Z',
      changes: artifacts.map((artifact) => ({
        action: 'created',
        artifactId: artifact.id,
        artifact,
      })),
    },
  });

  const writeTranscript = (records: ChatRecord[]) => {
    writeFileSync(
      transcriptPath,
      `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );
  };

  // 【補足】テストごとに新しい一時ディレクトリで SessionService を作り、トランスクリプト・
  // アクティブ側サイドカー・アーカイブ側（`archive/` 配下）サイドカーのパスを求めておく。
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-artifact-summary-'));
    service = new SessionService(root, {
      runtimeBaseDir: path.join(root, '.qwen'),
    });
    transcriptPath = service.getSessionTranscriptPath(SESSION_ID);
    mkdirSync(path.dirname(transcriptPath), { recursive: true });
    sidecarPath = sessionArtifactSummarySidecarPath(
      path.dirname(transcriptPath),
      SESSION_ID,
    );
    archivedSidecarPath = sessionArtifactSummarySidecarPath(
      path.join(path.dirname(transcriptPath), 'archive'),
      SESSION_ID,
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】基本ケース: サイドカー導入前の旧セッション（ジャーナルはあるがサイドカーが無い）を
  // loadSession() で開くと、ジャーナルから数えた件数（2）でサイドカーが作られる。
  it('seeds the sidecar from the journal on load (legacy session)', async () => {
    writeTranscript([
      userRecord(),
      artifactEventRecord([
        persistedArtifact('https://example.com/seed-a'),
        persistedArtifact('https://example.com/seed-b'),
      ]),
    ]);
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();

    const loaded = await service.loadSession(SESSION_ID);

    expect(loaded?.artifactSnapshot?.artifacts).toHaveLength(2);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  // 【補足】アーティファクトの無いセッションに件数 0 のサイドカーを新規作成しない（無駄なファイルを増やさない）。
  it('does not seed a sidecar for a session without artifacts', async () => {
    writeTranscript([userRecord()]);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  it('does not rewrite the sidecar when it already carries the count', async () => {
    writeTranscript([
      userRecord(),
      artifactEventRecord([persistedArtifact('https://example.com/seed-a')]),
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 1);
    const beforeIno = statSync(sidecarPath).ino;

    await service.loadSession(SESSION_ID);

    // A warm load must add no disk write: the atomic write's temp+rename
    // changes the inode on every write, so an unchanged inode witnesses
    // no write (a millisecond timestamp could collide within one ms).
    //
    // 日本語
    // 二回目以降の読み込みでは、ディスクへの書き込みを追加してはいけません。
    // アトミックな書き込みは一時ファイルの改名を使い、書き込みのたびに inode が変わります。
    // inode が同じなら書き込んでいないと分かります。ミリ秒精度の時刻では同じ 1 ms 内で値が一致する場合があります。
    expect(statSync(sidecarPath).ino).toBe(beforeIno);
  });

  it('heals a stale positive sidecar to zero when the journal has no artifacts', async () => {
    // A failed best-effort zero write must not leave a phantom count
    // forever: the authoritative load corrects an EXISTING sidecar to zero.
    // No artifact records at all → the rebuild returns undefined; that is
    // still a zero count for healing.
    //
    // 日本語
    // 件数を 0 にする補助的な書き込みが失敗しても、古い件数を残し続けてはいけません。
    // ジャーナルの読み込みで内容を確定できたら、既存の補助ファイルを 0 に直します。
    // 成果物のレコードが一件もなければ、再構築の結果は undefined です。
    // 件数の補正では、この場合も 0 として扱います。
    writeTranscript([userRecord()]);
    writeSessionArtifactSummarySidecar(sidecarPath, 3);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      0,
    );
  });

  it('heals a stale sidecar to zero when every artifact was removed', async () => {
    // The journal still carries artifact records (created then removed),
    // so the rebuild returns a defined empty snapshot — the other zero
    // shape the heal must cover.
    //
    // 日本語
    // 成果物を作成後に削除しているので、ジャーナルにはまだ成果物のレコードがあります。
    // 再構築は定義済みの空のスナップショットを返します。
    // 件数の補正では、この形も 0 として扱います。
    const a = persistedArtifact('https://example.com/heal-a');
    writeTranscript([
      userRecord(),
      artifactEventRecord([a]),
      {
        ...artifactEventRecord([], 2),
        systemPayload: {
          v: 2,
          sessionId: SESSION_ID,
          sequence: 2,
          recordedAt: '2026-11-17T00:00:02.000Z',
          changes: [
            {
              action: 'removed',
              artifactId: a.id,
              artifact: a,
              reason: 'explicit',
            },
          ],
        },
      },
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 1);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      0,
    );
  });

  it('does not seed from a partial transcript read', async () => {
    // A non-object JSON line flags the read incomplete (jsonl.read fires
    // onIncompleteRead); the seed must not publish a count rebuilt from a
    // partial transcript.
    //
    // 日本語
    // オブジェクト以外の JSON 行があると、jsonl.read は onIncompleteRead を呼び、読み取りを不完全とします。
    // 初期化処理は、不完全な会話記録で再構築した件数を
    // 公開してはいけません。
    writeFileSync(
      transcriptPath,
      `${JSON.stringify(userRecord())}\n${JSON.stringify(
        artifactEventRecord([
          persistedArtifact('https://example.com/seed-a'),
          persistedArtifact('https://example.com/seed-b'),
        ]),
      )}\n42\n`,
      'utf8',
    );

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  // 【補足】サイドカーの件数（99）がジャーナル（2 件）と食い違っていれば、読み込み時に正しい値へ直す。
  it('refreshes a stale sidecar count on load', async () => {
    writeTranscript([
      userRecord(),
      artifactEventRecord([
        persistedArtifact('https://example.com/seed-a'),
        persistedArtifact('https://example.com/seed-b'),
      ]),
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 99);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  // 【補足】アーカイブ時はサイドカーもトランスクリプトと一緒に `archive/` へ移動し、解除時に戻る。
  // ここでは件数を再計算せず、ファイルをそのまま移動する（値 4 が保たれる）ことを確認する。
  it('moves the sidecar through archive and unarchive', async () => {
    writeTranscript([userRecord()]);
    writeSessionArtifactSummarySidecar(sidecarPath, 4);

    const archived = await service.archiveSessions([SESSION_ID]);
    expect(archived.archived).toEqual([SESSION_ID]);
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
    expect(
      readSessionArtifactSummarySidecar(archivedSidecarPath)?.artifactCount,
    ).toBe(4);

    const unarchived = await service.unarchiveSessions([SESSION_ID]);
    expect(unarchived.unarchived).toEqual([SESSION_ID]);
    expect(
      readSessionArtifactSummarySidecar(archivedSidecarPath),
    ).toBeUndefined();
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      4,
    );
  });

  // 【補足】セッション削除時は、アクティブ側・アーカイブ側どちらのサイドカーも消す。
  it('drops the sidecar together with the session in both states', async () => {
    writeTranscript([userRecord()]);
    writeSessionArtifactSummarySidecar(sidecarPath, 2);
    mkdirSync(path.dirname(archivedSidecarPath), { recursive: true });
    writeSessionArtifactSummarySidecar(archivedSidecarPath, 7);

    await expect(service.removeSession(SESSION_ID)).resolves.toBe(true);

    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
    expect(
      readSessionArtifactSummarySidecar(archivedSidecarPath),
    ).toBeUndefined();
  });

  // 【補足】以下 4 つは「競合解決」（同じ ID のトランスクリプトがアクティブ側とアーカイブ側の両方にある状態で
  // resolveConflicts: true を指定）のテスト。片方を保持（kept）し、もう片方を破棄（dropped）する。
  // 件数はトランスクリプトごとの値なので、破棄側の件数を保持側へ移すと誤った件数になる。
  it('discards the dropped side count on a conflict archive', async () => {
    // The kept (archived) transcript has a different artifact set; the
    // dropped (active) count must not transfer onto it.
    //
    // 日本語
    // 保持するアーカイブ側の会話記録には、別の成果物の集合があります。
    // 破棄するアクティブ側の件数を移してはいけません。
    writeTranscript([userRecord()]);
    writeSessionArtifactSummarySidecar(sidecarPath, 3);
    mkdirSync(path.dirname(archivedSidecarPath), { recursive: true });
    writeFileSync(
      path.join(path.dirname(archivedSidecarPath), `${SESSION_ID}.jsonl`),
      `${JSON.stringify(userRecord())}\n`,
      'utf8',
    );
    writeSessionArtifactSummarySidecar(archivedSidecarPath, 7);

    const result = await service.archiveSessions([SESSION_ID], {
      resolveConflicts: true,
    });

    expect(result.resolvedConflicts).toEqual([SESSION_ID]);
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
    expect(
      readSessionArtifactSummarySidecar(archivedSidecarPath)?.artifactCount,
    ).toBe(7);
  });

  it('discards the dropped side count on a conflict unarchive', async () => {
    // Mirror of the archive conflict: kept active keeps its own count; the
    // dropped archived side's count must not survive.
    //
    // 日本語
    // アーカイブ時の競合と逆の場合です。保持するアクティブ側には自身の件数が残り、
    // 破棄するアーカイブ側の件数は残りません。
    writeTranscript([userRecord()]);
    writeSessionArtifactSummarySidecar(sidecarPath, 7);
    mkdirSync(path.dirname(archivedSidecarPath), { recursive: true });
    writeFileSync(
      path.join(path.dirname(archivedSidecarPath), `${SESSION_ID}.jsonl`),
      `${JSON.stringify(userRecord())}\n`,
      'utf8',
    );
    writeSessionArtifactSummarySidecar(archivedSidecarPath, 3);

    const result = await service.unarchiveSessions([SESSION_ID], {
      resolveConflicts: true,
    });

    expect(result.resolvedConflicts).toEqual([SESSION_ID]);
    expect(
      readSessionArtifactSummarySidecar(archivedSidecarPath),
    ).toBeUndefined();
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      7,
    );
  });

  it('does not transfer the dropped count onto a kept side with no sidecar (archive)', async () => {
    // The realistic legacy shape: the kept (archived) transcript predates
    // the sidecar, so it has none. The dropped count must be discarded,
    // not moved onto the kept side; the load-time seed regenerates it.
    //
    // 日本語
    // 以前の形式で実際にあり得るケースです。保持するアーカイブ側の記録は、
    // 補助ファイルの導入前に書いたため、補助ファイルを持ちません。破棄する側の件数は移さず消し、
    // 読み込み時の初期化で補助ファイルを作り直します。
    writeTranscript([userRecord()]);
    writeSessionArtifactSummarySidecar(sidecarPath, 3);
    mkdirSync(path.dirname(archivedSidecarPath), { recursive: true });
    writeFileSync(
      path.join(path.dirname(archivedSidecarPath), `${SESSION_ID}.jsonl`),
      `${JSON.stringify(userRecord())}\n`,
      'utf8',
    );

    const result = await service.archiveSessions([SESSION_ID], {
      resolveConflicts: true,
    });

    expect(result.resolvedConflicts).toEqual([SESSION_ID]);
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
    expect(
      readSessionArtifactSummarySidecar(archivedSidecarPath),
    ).toBeUndefined();
  });

  // 【補足】上のテストのアーカイブ解除版: 保持するアクティブ側にサイドカーが無い場合も、破棄する
  // アーカイブ側の件数を移さず、両方とも無い状態になる（次回読み込み時の初期化で作り直される）。
  it('does not transfer the dropped count onto a kept side with no sidecar (unarchive)', async () => {
    writeTranscript([userRecord()]);
    mkdirSync(path.dirname(archivedSidecarPath), { recursive: true });
    writeFileSync(
      path.join(path.dirname(archivedSidecarPath), `${SESSION_ID}.jsonl`),
      `${JSON.stringify(userRecord())}\n`,
      'utf8',
    );
    writeSessionArtifactSummarySidecar(archivedSidecarPath, 3);

    const result = await service.unarchiveSessions([SESSION_ID], {
      resolveConflicts: true,
    });

    expect(result.resolvedConflicts).toEqual([SESSION_ID]);
    expect(
      readSessionArtifactSummarySidecar(archivedSidecarPath),
    ).toBeUndefined();
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  it('keeps the sidecar in step with a cold library removal', async () => {
    // Three artifacts with one removed: the expected 2 is the REMAINING
    // count, not the removed batch's size (which a 2/1 fixture cannot
    // distinguish from the subtraction).
    //
    // 日本語
    // 三つの成果物から一件を削除するので、期待する 2 は残りの件数です。
    // 2 件から 1 件を削除する例では、削除件数と
    // 差し引いた残りが同じため、どちらを数えたか判別できません。
    const a = persistedArtifact('https://example.com/lib-a');
    const b = persistedArtifact('https://example.com/lib-b');
    const c = persistedArtifact('https://example.com/lib-c');
    writeTranscript([userRecord(), artifactEventRecord([a, b, c])]);
    writeSessionArtifactSummarySidecar(sidecarPath, 3);

    // 【補足】removeSessionArtifactForLibrary() は、セッションを開いていない（cold）状態でライブラリ画面から
    // アーティファクトを削除する API【推測】。第 3 引数のフックは、ストレージ未変更の確認と
    // 変更可否の確認で、ここでは何もしない（常に許可）スタブを渡している。
    const removed = await service.removeSessionArtifactForLibrary(
      SESSION_ID,
      a.id,
      {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      },
    );

    expect(removed).toBe(true);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  // 【補足】複数件の一括削除（removeSessionArtifactsForLibrary）でも、削除後の件数（3 - 2 = 1）が反映される。
  it('subtracts the whole removed batch on a cold library removal', async () => {
    const a = persistedArtifact('https://example.com/lib-a');
    const b = persistedArtifact('https://example.com/lib-b');
    const c = persistedArtifact('https://example.com/lib-c');
    writeTranscript([userRecord(), artifactEventRecord([a, b, c])]);
    writeSessionArtifactSummarySidecar(sidecarPath, 3);

    const removed = await service.removeSessionArtifactsForLibrary(
      SESSION_ID,
      [a.id, b.id],
      {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      },
    );

    expect(removed).toEqual([a.id, b.id]);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  it('recounts restorable survivors without non-snapshot published file locators on removal', async () => {
    // The widened shared predicate governs the removal recount too: the
    // published file: locator is not restorable, so removing one of the
    // two restorable links leaves 1, not 2.
    //
    // 日本語
    // 共通の拡張した判定条件は、削除後の再集計にも適用します。
    // 公開済みの file: ロケーターは復元できないため、復元可能な二件のリンクから一件を削除すると、
    // 残る件数は 1 です。
    const a = persistedArtifact('https://example.com/rm-keep-a');
    const b = persistedArtifact('https://example.com/rm-keep-b');
    const locator: PersistedSessionArtifact = {
      ...persistedArtifact('file:///tmp/legacy/rm.pdf'),
      storage: 'published',
    };
    writeTranscript([userRecord(), artifactEventRecord([a, b, locator])]);
    writeSessionArtifactSummarySidecar(sidecarPath, 2);

    const removed = await service.removeSessionArtifactsForLibrary(
      SESSION_ID,
      [b.id],
      {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      },
    );

    expect(removed).toEqual([b.id]);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  it('does not clobber a correct sidecar from a journal with a history gap', async () => {
    // The orphaned second user breaks the history chain: the active
    // branch is just user-2, so the preceding event's parent user-1 is
    // off it and only the orphan event (parented to the active leaf
    // user-2) is selected — the rebuild sees 1 of 3, with no warning
    // (verified against selectActiveSideArtifactRecordUuids). A complete
    // PARSE is not an authoritative read — gaps.length alone refuses the
    // seed, which must leave the correct sidecar alone.
    //
    // 日本語
    // 孤立した二件目のユーザーレコードが履歴の連鎖を切ります。
    // アクティブな分岐には user-2 しかなく、前のイベントの親 user-1 はその外にあります。
    // アクティブな末端 user-2 を親とする、孤立したイベントだけを選びます。
    // 再構築には三件のうち一件しか入らず、警告もありません。
    // selectActiveSideArtifactRecordUuids で確認できます。解析が完了していても、
    // 読み取り内容が確定しているとは限りません。gaps.length だけで初期化を見送るので、
    // 正しい補助ファイルには手を加えてはいけません。
    // 【補足】レコードの並びと親子関係:
    //   user-1 ← artifact-event-1（a, b）   … 親 'missing-parent' の user-2 によりアクティブ分岐から外れる
    //   'missing-parent'（存在しない）← user-2 ← artifact-event-orphan（c）
    // アクティブ分岐は末尾（leaf）から親を辿って作るので、存在しない親で途切れる＝履歴の欠落（gap）。
    // そのまま数えると 1 件になるが、正しい既存値 3 を上書きしてはいけない。
    const a = persistedArtifact('https://example.com/gap-a');
    const b = persistedArtifact('https://example.com/gap-b');
    const c = persistedArtifact('https://example.com/gap-c');
    const orphanUser: ChatRecord = {
      uuid: 'user-2',
      parentUuid: 'missing-parent',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:02.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'orphaned prompt' }] },
    };
    const orphanEvent: ChatRecord = {
      ...artifactEventRecord([c], 2),
      uuid: 'artifact-event-orphan',
      parentUuid: 'user-2',
    };
    writeTranscript([
      userRecord(),
      artifactEventRecord([a, b]),
      orphanUser,
      orphanEvent,
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 3);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      3,
    );
  });

  it('does not seed from a journal the mutation guard would refuse', async () => {
    // A record-level damage warning (event without a changes array) is
    // one the library removal path treats as non-authoritative; the seed
    // must refuse the same journal instead of publishing its undercount.
    //
    // 日本語
    // changes 配列のないイベントによるレコード単位の破損警告です。
    // ライブラリの削除経路はこの読み取りを確定した結果として扱いません。
    // 初期化も同じジャーナルを拒否し、過少な件数を公開してはいけません。
    const a = persistedArtifact('https://example.com/warn-a');
    const damaged: ChatRecord = {
      uuid: 'artifact-event-damaged',
      parentUuid: 'user-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:02.000Z',
      type: 'system',
      subtype: 'session_artifact_event',
      cwd: root,
      version: '1.0.0',
      // Deliberately malformed: an event payload without a changes array.
      //
      // 日本語
      // 意図的に壊した入力です。イベントのペイロードに changes 配列がありません。
      systemPayload: {
        v: 2,
        sessionId: SESSION_ID,
        sequence: 2,
        recordedAt: '2026-11-17T00:00:02.000Z',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([userRecord(), artifactEventRecord([a]), damaged]);
    writeSessionArtifactSummarySidecar(sidecarPath, 5);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      5,
    );
  });

  it('still seeds when the only warnings are per-artifact skips', async () => {
    // Tolerated warnings (missing id/title) leave the surviving sequence
    // trustworthy: the seed publishes the rebuilt count, not the stale one.
    //
    // 日本語
    // id や title がない場合の許容される警告は、残ったイベントの並びの信頼性を損ないません。
    // 初期化は古い件数に代えて、再構築した件数を公開します。
    const a = persistedArtifact('https://example.com/tolerated-a');
    // 【補足】title を消したアーティファクトは再構築時に個別にスキップされる（警告付き）ので、
    // 数えられるのは a の 1 件だけ。スプレッドでコピーしてから delete するのは、元オブジェクトを壊さないため。
    const titleless = { ...persistedArtifact('https://example.com/no-title') };
    delete (titleless as { title?: string }).title;
    writeTranscript([userRecord(), artifactEventRecord([a, titleless])]);
    writeSessionArtifactSummarySidecar(sidecarPath, 7);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  // 【補足】ライブラリ削除後の件数は「単純な引き算」ではなく「残ったもののうち復元可能なものを数え直す」
  // ことを確認する。旧形式の公開済み html（file: URL、storage: 'published'）は復元対象外なので数えない。
  it('counts restorable survivors on a cold library removal with legacy artifacts', async () => {
    const link = persistedArtifact('https://example.com/removal-link');
    const legacyUrl = 'file:///tmp/legacy-removal/index.html';
    const legacy: PersistedSessionArtifact = {
      id: stableSessionArtifactId(SESSION_ID, `url:${legacyUrl}`),
      kind: 'html',
      storage: 'published',
      source: 'client',
      status: 'available',
      title: 'Legacy published page',
      url: legacyUrl,
      retention: 'restorable',
      clientRetained: true,
      createdAt: '2026-11-17T00:00:00.000Z',
      updatedAt: '2026-11-17T00:00:00.000Z',
    };
    writeTranscript([userRecord(), artifactEventRecord([link, legacy])]);
    writeSessionArtifactSummarySidecar(sidecarPath, 1);

    const removed = await service.removeSessionArtifactForLibrary(
      SESSION_ID,
      link.id,
      {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      },
    );

    expect(removed).toBe(true);
    // The legacy html is not restorable, so removing the link leaves zero
    // restorable survivors — not raw rebuild (2) minus batch (1).
    //
    // 日本語
    // 以前の形式の html は復元できないため、リンクを削除すると復元可能なものは 0 件です。
    // 生の再構築の件数 2 から削除要求の件数 1 を引いた値ではありません。
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      0,
    );
  });

  it('counts restorable survivors, not a decrement by the requested batch', async () => {
    // A stale id in the removal batch must not shrink the count: the
    // survivors are recounted, not subtracted by requestedIds.size.
    //
    // 日本語
    // 削除要求に古い ID が混ざっても、残る件数を減らしてはいけません。
    // requestedIds.size を引くのではなく、残った成果物を数え直します。
    const a = persistedArtifact('https://example.com/stale-a');
    const b = persistedArtifact('https://example.com/stale-b');
    const c = persistedArtifact('https://example.com/stale-c');
    writeTranscript([userRecord(), artifactEventRecord([a, b, c])]);
    writeSessionArtifactSummarySidecar(sidecarPath, 3);

    const removed = await service.removeSessionArtifactsForLibrary(
      SESSION_ID,
      [a.id, 'absent-id'],
      {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      },
    );

    expect(removed).toEqual([a.id]);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  it('seeds the restorable set the bridge restores, not the raw rebuild', async () => {
    // A non-html published file: locator without a preview snapshot is
    // refused by the bridge on restore whatever its kind or id; the seed
    // must exclude it too, or the count flips between the seed and the
    // next durable event stamp for the session's life.
    //
    // 日本語
    // プレビューのスナップショットを持たない、HTML 以外の公開済み file: ロケーターです。
    // kind や id にかかわらず、復元時にブリッジが拒否します。初期化でも除く必要があります。
    // 除かなければ、初期化と次の永続イベントの件数記録のたびに、
    // セッションの件数が食い違います。
    const kept = persistedArtifact('https://example.com/kept-link');
    const dropped: PersistedSessionArtifact = {
      ...persistedArtifact('file:///tmp/legacy/report.pdf'),
      storage: 'published',
    };
    writeTranscript([userRecord(), artifactEventRecord([kept, dropped])]);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  it('does not seed an artifact-only transcript that no restore path can open', async () => {
    // A transcript with only artifact events reconstructs no message at
    // all: loadSession returns undefined and the projection is undefined,
    // so no cold open delivers these artifacts. A count here would
    // advertise a set the opened session can never show (review round-5
    // R5-1); the honest state is no sidecar. Metadata-bearing side-records
    // transcripts (the production shape) reconstruct their creation
    // records and are seeded — see the session_source cases.
    //
    // 日本語
    // 成果物のイベントしかない会話記録は、メッセージを一件も再構築できません。
    // loadSession も表示用の復元データも undefined になります。
    // したがって、ディスクから新たに開いても、これらの成果物は配信されません。
    // ここで件数を記録すると、開いたセッションで表示できない成果物を案内します（レビュー第 5 ラウンド R5-1）。
    // この場合は補助ファイルを作りません。メタデータを持つ補助レコードを含む会話記録なら、
    // 本番と同じ形で作成時のレコードが再構築され、
    // 初期化の対象になります。session_source のケースを参照してください。
    const a = persistedArtifact('https://example.com/side-only-a');
    const b = persistedArtifact('https://example.com/side-only-b');
    writeTranscript([{ ...artifactEventRecord([a, b]), parentUuid: null }]);

    const loaded = await service.loadSession(SESSION_ID);

    expect(loaded).toBeUndefined();
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  // 【補足】ユーザーメッセージが無くても、custom_title のようなメタデータレコードがあれば
  // loadSession() がセッションを再構築できるので、件数の初期化対象になる（上のテストとの対比）。
  it('seeds a side-records-only session that also carries a custom title', async () => {
    const a = persistedArtifact('https://example.com/side-title-a');
    const title: ChatRecord = {
      uuid: 'title-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        customTitle: 'Pre-prompt session',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([title, { ...artifactEventRecord([a]), parentUuid: null }]);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  it('does not seed through the projection when no projection can be built', async () => {
    // The daemon/ACP funnel reads via readRestoreProjection and never
    // calls loadSession. A missing projection means the index builder
    // found no conversation record at all — nothing downstream carries an
    // artifactSnapshot for it, so the seed must not write a count, and the
    // auxiliary read must not even run (review round-5 R5-1).
    //
    // 日本語
    // デーモンと ACP の経路は readRestoreProjection で読み取り、loadSession は呼びません。
    // 復元データがなければ、索引の構築時に
    // 会話のレコードが一件も見つからなかったことを示します。
    // 後続にも artifactSnapshot は渡らないため、初期化は件数を書かず、
    // 補助的な読み取り自体も行いません（レビュー第 5 ラウンド R5-1）。
    // 【補足】readAllRecords は SessionService の private メソッドなので、`as unknown as {...}` で
    // 型を付け替えてから vi.spyOn で監視する（TypeScript の private はコンパイル時だけの制約で、
    // 実行時には普通のプロパティとしてアクセスできる。Java のリフレクションに近い使い方）。
    // 「呼ばれていない」ことで、余計なトランスクリプト全件読み込みが走らないことを確認する。
    const readSpy = vi.spyOn(
      service as unknown as {
        readAllRecords: (
          filePath: string,
          onIncompleteRead?: () => void,
        ) => Promise<ChatRecord[]>;
      },
      'readAllRecords',
    );
    const a = persistedArtifact('https://example.com/projection-a');
    const b = persistedArtifact('https://example.com/projection-b');
    writeTranscript([{ ...artifactEventRecord([a, b]), parentUuid: null }]);

    const projection = await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });

    expect(projection).toBeUndefined();
    expect(readSpy).not.toHaveBeenCalled();
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
    readSpy.mockRestore();
  });

  it('seeds a side-records-only session carrying the creation-time session_source record', async () => {
    // Every daemon/Web Shell session persists session_source at creation,
    // before any prompt — the shape gate must admit it (review round-2
    // arm A: the real production shape, not a hand-built artifact-only one).
    //
    // 日本語
    // デーモンと Web Shell の全セッションは、作成時に session_source を保存します。
    // 最初のプロンプトより前なので、形式を判定する処理がこのレコードを受理する必要があります。
    // レビュー第 2 ラウンドの分岐 A です。成果物だけを含む手作りの記録ではなく、本番の形式を使います。
    const a = persistedArtifact('https://example.com/source-a');
    const b = persistedArtifact('https://example.com/source-b');
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      sourceRecord,
      { ...artifactEventRecord([a, b]), parentUuid: 'source-1' },
    ]);

    // 【補足】readRestoreProjection() は daemon / ACP がセッションを復元するときの読み取り経路
    // （projection funnel）。replay: { kind: 'none' } は会話の再生データを要求しない指定【推測】。
    // apiHistory（LLM に渡す会話履歴）が空＝会話の無い「メタデータ＋アーティファクトだけ」の形であることも確認している。
    const projection = await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });

    expect(projection?.runtime.apiHistory.length).toBe(0);
    // Count and delivery share one source: the sidecar must equal the
    // artifact set this projection actually carries (review round-6 R6-1).
    //
    // 日本語
    // 件数と配信は同じ情報源を使います。補助ファイルの件数は、
    // 復元データが実際に持つ成果物の集合と一致する必要があります（レビュー第 6 ラウンド R6-1）。
    expect(projection?.runtime.artifactSnapshot?.artifacts.length).toBe(2);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  // 【補足】上と同じ session_source 付きの形を、もう一方の経路 loadSession()（CLI 側）で開いても初期化されること。
  // 2 つの経路のどちらで初めて開いても件数が付くことを、ペアのテストで保証している。
  it('seeds a session_source-bearing side-records transcript through loadSession too', async () => {
    const a = persistedArtifact('https://example.com/source-load');
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      sourceRecord,
      { ...artifactEventRecord([a]), parentUuid: null },
    ]);

    const loaded = await service.loadSession(SESSION_ID);

    expect(loaded).toBeDefined();
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  it('seeds a side-records transcript carrying the creation-time session_model record', async () => {
    // Web Shell create+attach awaits setModel before the first prompt,
    // which persists a system/session_model record — the shape gate must
    // admit every creation-time metadata record, not an enumerated few
    // (review round-3 arm A: [session_source, session_model, events]).
    //
    // 日本語
    // Web Shell は作成と接続の際、最初のプロンプトより前に setModel の完了を待ちます。
    // この処理は system/session_model を保存します。形式を調べる処理は、
    // 作成時のメタデータレコードをすべて受理する必要があります。
    // レビュー第 3 ラウンドの分岐 A では、[session_source, session_model, events] の順です。
    const a = persistedArtifact('https://example.com/model-a');
    const b = persistedArtifact('https://example.com/model-b');
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    const modelRecord: ChatRecord = {
      uuid: 'model-1',
      parentUuid: 'source-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.500Z',
      type: 'system',
      subtype: 'session_model',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        modelId: 'fake-model',
        authType: 'openai',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      sourceRecord,
      modelRecord,
      { ...artifactEventRecord([a, b]), parentUuid: 'model-1' },
    ]);

    const projection = await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });

    expect(projection?.runtime.apiHistory.length).toBe(0);
    // Count and delivery share one source (review round-6 R6-1).
    //
    // 日本語
    // 件数と配信は同じ情報源を使います（レビュー第 6 ラウンド R6-1）。
    expect(projection?.runtime.artifactSnapshot?.artifacts.length).toBe(2);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  // 【補足】session_model 付きの形を loadSession() 経路で開いた場合のペアテスト。
  it('seeds a session_model-bearing side-records transcript through loadSession too', async () => {
    const a = persistedArtifact('https://example.com/model-load-a');
    const b = persistedArtifact('https://example.com/model-load-b');
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    const modelRecord: ChatRecord = {
      uuid: 'model-1',
      parentUuid: 'source-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.500Z',
      type: 'system',
      subtype: 'session_model',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        modelId: 'fake-model',
        authType: 'openai',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      sourceRecord,
      modelRecord,
      { ...artifactEventRecord([a, b]), parentUuid: null },
    ]);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  // Mirrors the service's MAX_TRANSCRIPT_READ_BYTES (not exported).
  //
  // 日本語
  // サービスがエクスポートしていない MAX_TRANSCRIPT_READ_BYTES と同じ値です。
  const MAX_TRANSCRIPT_READ_BYTES = 64 * 1024 * 1024;

  // 【補足】custom_title レコードを作るヘルパー。下の writeTranscriptOfSize() で、タイトル文字列の長さを
  // 調整してトランスクリプトを狙ったバイト数にするための「詰め物（padding）」として使う。
  const titleRecord = (title: string): ChatRecord => ({
    uuid: 'title-1',
    parentUuid: null,
    sessionId: SESSION_ID,
    timestamp: '2026-11-17T00:00:00.000Z',
    type: 'system',
    subtype: 'custom_title',
    cwd: root,
    version: '1.0.0',
    systemPayload: {
      customTitle: title,
    } as unknown as ChatRecord['systemPayload'],
  });

  // 【補足】トランスクリプトのファイルサイズをちょうど targetBytes バイトにして書き出す。
  // 手順: 1) 空タイトルで全レコードを JSON 化したサイズを測る → 2) 目標との差（末尾改行 1 バイト分を引く）を
  // pad とする → 3) 'x' を pad 個並べたタイトルで書き直す。'x' は 1 文字 1 バイトなので正確に合わせられる。
  // サイズ上限ちょうど / 1 バイト超過の境界テストに使う。
  const writeTranscriptOfSize = (targetBytes: number, rest: ChatRecord[]) => {
    const base = [titleRecord(''), ...rest]
      .map((r) => JSON.stringify(r))
      .join('\n');
    const pad = targetBytes - Buffer.byteLength(base) - 1;
    writeTranscript([titleRecord('x'.repeat(pad)), ...rest]);
  };

  it('aligns the sidecar across both funnels for a non-tail-parented journal', async () => {
    // The recorder writes custom_title / re-anchored session_source with
    // updateActiveTail=false. For a metadata-only active chain the
    // side-record selector includes every artifact record, so the
    // projection delivers the same set the load rebuild counts and the
    // recorder stamps — one delivered-set definition, no oscillation
    // between the two funnels (review round-7 R7-1).
    //
    // 日本語
    // 記録器は custom_title と末尾に再記録した session_source を、
    // updateActiveTail=false で書き込みます。メタデータだけのアクティブな連鎖のとき、
    // 補助レコードの選択処理は、成果物のレコードを全て含めます。
    // そのため、復元データが配信する集合は読み込み時に数え直す集合、
    // および記録器が件数を付ける集合と同じです。配信対象の定義を共通にし、
    // 二つの経路で件数が揺れないようにします（レビュー第 7 ラウンド R7-1）。
    const a = persistedArtifact('https://example.com/nontail-a');
    const b = persistedArtifact('https://example.com/nontail-b');
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    const title: ChatRecord = {
      uuid: 'title-1',
      parentUuid: 'source-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.500Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        customTitle: 'Non-tail',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      sourceRecord,
      title,
      { ...artifactEventRecord([a, b]), parentUuid: 'source-1' },
    ]);

    // 【補足】同じトランスクリプトを 1) loadSession() → 2) readRestoreProjection() の順に開き、
    // 両経路の配信集合と、サイドカーの件数が変わらない（揺れない）ことを確かめる。
    const loaded = await service.loadSession(SESSION_ID);
    expect(loaded?.artifactSnapshot?.artifacts.length).toBe(2);
    const afterLoad =
      readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount;
    expect(afterLoad).toBe(2);

    const projection = await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(projection?.runtime.apiHistory.length).toBe(0);
    expect(projection?.runtime.artifactSnapshot?.artifacts.length).toBe(2);
    // One delivered-set definition: pin membership, not just size — an
    // equal-size different-membership delivery would otherwise stay green.
    //
    // 日本語
    // 配信対象の定義が共通であることを、件数だけでなく集合の要素で確認します。
    // 件数だけなら、同じ件数の異なる集合を配信してもテストが通ります。
    const loadIds = loaded?.artifactSnapshot?.artifacts
      .map((artifact) => artifact.id)
      .sort();
    const projectionIds = projection?.runtime.artifactSnapshot?.artifacts
      .map((artifact) => artifact.id)
      .sort();
    expect(projectionIds).toEqual(loadIds);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      afterLoad,
    );
  });

  it('heals a stale sidecar to zero when the journal has no artifacts', async () => {
    // A metadata-only journal with no artifact records delivers nothing;
    // an existing stale count heals to zero, and no sidecar is created
    // from absent.
    //
    // 日本語
    // メタデータだけのジャーナルに成果物レコードがなければ、何も配信しません。
    // 古い件数を持つ既存の補助ファイルは 0 に補正し、
    // もともと補助ファイルがなければ作成しません。
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([sourceRecord]);

    // 【補足】前半: サイドカーが無い状態で開いても 0 件のファイルは作らない。
    // 後半: 古い件数 2 のサイドカーを置いてから開くと 0 に修正される（projection 経路版の補正テスト）。
    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();

    writeSessionArtifactSummarySidecar(sidecarPath, 2);
    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      0,
    );
  });

  it('keeps a correct sidecar when the projection journal is damaged or refused', async () => {
    // The projection seed applies the load seed's authority gates: a
    // forward-version (refused) event or a change-less (damaged) event
    // must not heal a correct count to the empty delivery — the library
    // mutation guard refuses the same journal (review round-7 R6-1).
    //
    // 日本語
    // 復元データによる初期化にも、読み込みによる初期化と同じ、読み取り結果の信頼性の判定を適用します。
    // 新しすぎて拒否した版のイベントや、変更内容がなく壊れたイベントを含む場合は、
    // 配信結果が空でも正しい件数を 0 にしてはいけません。
    // ライブラリの変更処理も同じジャーナルを拒否します（レビュー第 7 ラウンド R6-1）。
    const a = persistedArtifact('https://example.com/damaged-a');
    const b = persistedArtifact('https://example.com/damaged-b');
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    const refusedV3 = {
      ...artifactEventRecord([a, b]),
      uuid: 'artifact-event-v3',
      parentUuid: 'source-1',
      systemPayload: {
        v: 3,
        sessionId: SESSION_ID,
        sequence: 1,
        recordedAt: '2026-11-17T00:00:01.000Z',
        changes: [],
      },
    } as unknown as ChatRecord;
    // 【補足】ケース 1: このコードが知らない新しい版（v: 3）のイベントは「拒否」扱い。配信は空になるが、
    // 正しい既存値 2 を 0 に書き換えてはいけない。後半のケース 2 は changes 配列の無い「破損」イベント。
    writeTranscript([sourceRecord, refusedV3]);
    writeSessionArtifactSummarySidecar(sidecarPath, 2);

    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );

    const damaged = {
      uuid: 'artifact-event-damaged',
      parentUuid: 'source-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:01.000Z',
      type: 'system',
      subtype: 'session_artifact_event',
      cwd: root,
      version: '1.0.0',
      systemPayload: { v: 2, sessionId: SESSION_ID, sequence: 1 },
    } as unknown as ChatRecord;
    writeTranscript([sourceRecord, damaged]);

    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  it('refreshes a stale sidecar to the projection delivery, counting the restorable set', async () => {
    // The daemon funnel refreshes an existing sidecar on open (review
    // round-6 deferred pin), and counts the restorable subset of the
    // delivery: a non-snapshot published file locator is delivered in the
    // snapshot but not restorable, so it must not inflate the count.
    //
    // 日本語
    // デーモンの経路は、開いたときに既存の補助ファイルを更新します（レビュー第 6 ラウンドで保留した検証）。
    // 配信対象のうち、復元可能なものだけを数えます。
    // スナップショットを持たない公開済みファイルのロケーターは、復元データのスナップショットには含まれますが、
    // 復元はできないので件数を増やしてはいけません。
    const a = persistedArtifact('https://example.com/refresh-a');
    const b = persistedArtifact('https://example.com/refresh-b');
    const locator: PersistedSessionArtifact = {
      ...persistedArtifact('file:///tmp/legacy/refresh.pdf'),
      storage: 'published',
    };
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    const modelRecord: ChatRecord = {
      uuid: 'model-1',
      parentUuid: 'source-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.500Z',
      type: 'system',
      subtype: 'session_model',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        modelId: 'fake-model',
        authType: 'openai',
      } as unknown as ChatRecord['systemPayload'],
    };
    // 【補足】配信（artifactSnapshot）には a, b, locator の 3 件すべてが入るが、サイドカーに書く件数は
    // 復元可能な a, b の 2 件。「配信される数」と「一覧に出す数」の違いを確かめている。
    writeTranscript([
      sourceRecord,
      modelRecord,
      { ...artifactEventRecord([a, b, locator]), parentUuid: 'model-1' },
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 5);

    const projection = await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });

    expect(projection?.runtime.artifactSnapshot?.artifacts.length).toBe(3);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  it('skips the projection write when the sidecar already carries the delivery', async () => {
    // Equal-count write skip on the projection funnel: a warm open adds
    // no disk write (review round-7 deferred pin). The atomic write's
    // temp+rename changes the inode, so an unchanged inode witnesses no
    // write.
    //
    // 日本語
    // 復元データの経路でも、件数が同じなら書き込みを省きます。
    // 二回目以降のオープンでディスクに書き込みません（レビュー第 7 ラウンドで保留した検証）。
    // 一時ファイルを改名するアトミックな書き込みで inode は変わるため、同じ inode なら
    // 書き込んでいないと分かります。
    const a = persistedArtifact('https://example.com/equal-a');
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      sourceRecord,
      { ...artifactEventRecord([a]), parentUuid: 'source-1' },
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 1);
    const beforeIno = statSync(sidecarPath).ino;

    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });

    expect(statSync(sidecarPath).ino).toBe(beforeIno);
  });

  it('recounts restorable survivors on a non-tail-parented journal', async () => {
    // The removal recount and the projection delivery share the same
    // delivered-set definition for a metadata-only journal (review
    // round-7 deferred pin): removing one of two non-tail-parented
    // artifacts leaves 1, and the projection delivers 1.
    //
    // 日本語
    // 削除後の再集計と復元データからの配信は、
    // メタデータだけのジャーナルでも同じ配信集合を使います。
    // レビュー第 7 ラウンドで保留した検証です。末尾以外を親にする二つの成果物の一方を削除すると、
    // 残りは一件になり、復元データも一件を配信します。
    const a = persistedArtifact('https://example.com/nontail-rm-a');
    const b = persistedArtifact('https://example.com/nontail-rm-b');
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    const title: ChatRecord = {
      uuid: 'title-1',
      parentUuid: 'source-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.500Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        customTitle: 'Non-tail removal',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      sourceRecord,
      title,
      { ...artifactEventRecord([a, b]), parentUuid: 'source-1' },
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 2);

    const removed = await service.removeSessionArtifactsForLibrary(
      SESSION_ID,
      [a.id],
      {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      },
    );

    expect(removed).toEqual([a.id]);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
    const projection = await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(projection?.runtime.artifactSnapshot?.artifacts.length).toBe(1);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  // 【補足】ここから 4 つはトランスクリプトのサイズ上限（64 MiB）の境界テスト。会話の無いトランスクリプトの
  // 件数初期化は「補助的な読み取り」なので、巨大ファイルでは行わない（一覧のために重い読み込みをしない）。
  // 上限を 1 バイト超えたら初期化しない / ちょうど上限なら初期化する、という境界値（off-by-one）を確認する。
  it('skips the load seed above the transcript size cap for a conversation-less transcript', async () => {
    const a = persistedArtifact('https://example.com/cap-load-over');
    writeTranscriptOfSize(MAX_TRANSCRIPT_READ_BYTES + 1, [
      { ...artifactEventRecord([a]), parentUuid: null },
    ]);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  it('seeds through loadSession at exactly the transcript size cap', async () => {
    const a = persistedArtifact('https://example.com/cap-load-at');
    writeTranscriptOfSize(MAX_TRANSCRIPT_READ_BYTES, [
      { ...artifactEventRecord([a]), parentUuid: null },
    ]);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  it('keeps the conversation load seed uncapped above the transcript size cap', async () => {
    // The cap governs the conversation-less auxiliary seed only; a
    // conversation transcript's read is the load itself, and the restore
    // payload's embedded snapshot must not depend on the sidecar cap.
    //
    // 日本語
    // この上限は、会話のない記録の補助ファイルを初期化する読み取りだけに適用します。
    // 会話がある記録では、その読み取りがセッションの読み込みそのものであり、
    // 復元ペイロードに含めるスナップショットは補助ファイルの上限に左右されません。
    const a = persistedArtifact('https://example.com/cap-conversation');
    const bigUser: ChatRecord = {
      ...userRecord(),
      message: {
        role: 'user',
        parts: [{ text: 'x'.repeat(MAX_TRANSCRIPT_READ_BYTES) }],
      },
    };
    writeTranscript([bigUser, artifactEventRecord([a])]);

    const loaded = await service.loadSession(SESSION_ID);

    expect(loaded?.artifactSnapshot?.artifacts).toHaveLength(1);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  it('delivers the restore payload above the size cap even though the seed declines', async () => {
    // The cap is a sidecar-count policy, not a payload gate (review
    // round-9 R9-1): the load read completes authoritatively, so the
    // conversation-less seed declines to WRITE the sidecar above the cap
    // but the restore payload still carries the artifacts — the same
    // contract the sibling conversation branch pins.
    //
    // 日本語
    // レビュー第 9 ラウンド R9-1。上限は補助ファイルの件数生成に適用します。
    // 読み込みを完了して内容を確定できたため、
    // 会話のない記録に対する初期化は、上限を超えて補助ファイルを書き込まないだけです。
    // 復元ペイロードには引き続き成果物が入ります。
    // 会話のある分岐でも、別のテストが同じ条件を検証しています。
    const a = persistedArtifact('https://example.com/cap-payload-a');
    const b = persistedArtifact('https://example.com/cap-payload-b');
    writeTranscriptOfSize(MAX_TRANSCRIPT_READ_BYTES + 1, [
      { ...artifactEventRecord([a, b]), parentUuid: null },
    ]);

    const loaded = await service.loadSession(SESSION_ID);

    expect(loaded?.artifactSnapshot?.artifacts).toHaveLength(2);
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  it('delivers the active-branch payload for a rewound conversation-less session', async () => {
    // A session rewound to its first turn keeps the abandoned turns in the
    // file; the active chain is metadata-only with artifacts on it (review
    // round-9 R9-1). The helper's shape gate declines because the raw file
    // holds conversation records, but the authoritative load read must still
    // deliver the active-branch artifacts in the payload; only the sidecar
    // write is gated, so the preset count survives.
    //
    // 日本語
    // 最初のターンまで巻き戻したセッションも、破棄したターンをファイルに残します。
    // アクティブな連鎖にはメタデータだけがあり、そこに成果物があります（レビュー第 9 ラウンド R9-1）。
    // 生のファイルには会話レコードがあるため、補助処理は対象の形式ではないと判断します。
    // ただし、完全な読み込みで内容を確定できた場合は、アクティブな分岐の成果物を
    // ロードのペイロードに含める必要があります。制限するのは補助ファイルの書き込みだけなので、
    // あらかじめ記録した件数は残ります。
    const a = persistedArtifact('https://example.com/rewound-a');
    const b = persistedArtifact('https://example.com/rewound-b');
    const abandonedUser: ChatRecord = {
      ...userRecord(),
      uuid: 'abandoned-user',
    };
    const abandonedAssistant: ChatRecord = {
      uuid: 'abandoned-assistant',
      parentUuid: 'abandoned-user',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.500Z',
      type: 'assistant',
      cwd: root,
      version: '1.0.0',
      message: { role: 'assistant', parts: [{ text: 'abandoned turn' }] },
    };
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:01.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    // 【補足】ファイル内の並び: 破棄されたユーザー発言 → 破棄されたアシスタント応答 → session_source（親なし）
    // → アーティファクトイベント（親 source-1）。アクティブ分岐は末尾から辿るので source-1 系だけになる。
    // 期待: 配信には a, b が入り、サイドカーは書き換えず既存値 5 のまま。
    writeTranscript([
      abandonedUser,
      abandonedAssistant,
      sourceRecord,
      { ...artifactEventRecord([a, b]), parentUuid: 'source-1' },
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 5);

    const loaded = await service.loadSession(SESSION_ID);

    expect(
      loaded?.artifactSnapshot?.artifacts.map((artifact) => artifact.id).sort(),
    ).toEqual([a.id, b.id].sort());
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      5,
    );
  });

  it('skips the load seed when the size probe fails', async () => {
    // Metadata-bearing shape so the load funnel enters the helper (a pure
    // artifact-only transcript is refused by the empty-message gate and
    // would mask the size-probe skip). The projection funnel no longer
    // stats or reads — it counts its own delivery.
    //
    // 日本語
    // 読み込み経路が補助処理を通るよう、メタデータを含む形にします。
    // 成果物しかなければメッセージなしとして先に拒否され、
    // サイズ確認で書き込みを見送る検証ができません。復元データの経路では、
    // 自身が配信する内容を数えるため、stat や読み取りを行わなくなりました。
    const originalStat = fs.promises.stat.bind(fs.promises);
    // Fail only the helper's size probe (the first transcript stat); the
    // load's later mtime stat must still succeed, so the stub delegates
    // after the first call.
    //
    // 日本語
    // 補助処理のサイズ確認、つまり会話記録の最初の stat だけを失敗させます。
    // 後で読み込み側が mtime を取得する stat は成功する必要があります。
    // このため、スタブは最初の呼び出しの後は実際の処理へ委ねます。
    // 【補足】vi.spyOn(...).mockImplementation で fs.promises.stat を差し替え、対象パスへの 1 回目の呼び出しだけ
    // ENOENT（ファイル無し）エラーを投げる。Object.assign で Error に code プロパティを足し、Node.js の
    // 本物のファイルシステムエラーと同じ形にしている。最後に mockRestore() で元に戻す。
    let transcriptStatCalls = 0;
    const statSpy = vi
      .spyOn(fs.promises, 'stat')
      .mockImplementation(async (filePath, ...rest) => {
        if (filePath === transcriptPath) {
          transcriptStatCalls += 1;
          if (transcriptStatCalls === 1) {
            throw Object.assign(new Error('missing'), { code: 'ENOENT' });
          }
        }
        return originalStat(filePath, ...rest);
      });
    const a = persistedArtifact('https://example.com/stat-fail');
    const title: ChatRecord = {
      uuid: 'title-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        customTitle: 'Stat fail',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([title, { ...artifactEventRecord([a]), parentUuid: null }]);

    const loaded = await service.loadSession(SESSION_ID);

    // The size gate is a count policy: the sidecar is not written, but the
    // restore payload still carries the artifact (R9-1 payload fallback),
    // matching the sibling above-cap decline test.
    //
    // 日本語
    // サイズの判定は件数の生成に適用します。補助ファイルは書きませんが、
    // 復元ペイロードには成果物が残ります（R9-1 のペイロードの代替経路）。
    // 上限超過で書き込みを見送る別のテストと同じ動作です。
    expect(loaded?.artifactSnapshot?.artifacts).toHaveLength(1);
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
    statSpy.mockRestore();
  });

  it('recounts restorable survivors on a session_model-bearing transcript', async () => {
    // The shared shape gate also governs the library mutation guard: a
    // creation-metadata-bearing conversation-less transcript is a legal
    // removal target, not session_transcript_corrupt.
    //
    // 日本語
    // 共通の形式判定は、ライブラリの変更前の検査にも適用します。
    // 作成時のメタデータを含み、会話を含まない会話記録を、削除対象として受け入れます。
    // session_transcript_corrupt にはなりません。
    const a = persistedArtifact('https://example.com/model-lib-a');
    const b = persistedArtifact('https://example.com/model-lib-b');
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    const modelRecord: ChatRecord = {
      uuid: 'model-1',
      parentUuid: 'source-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.500Z',
      type: 'system',
      subtype: 'session_model',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        modelId: 'fake-model',
        authType: 'openai',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      sourceRecord,
      modelRecord,
      { ...artifactEventRecord([a, b]), parentUuid: null },
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 2);

    const removed = await service.removeSessionArtifactsForLibrary(
      SESSION_ID,
      [a.id],
      {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      },
    );

    expect(removed).toEqual([a.id]);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  // 【補足】ライブラリ削除の前提チェック（mutation guard）が、会話の無いトランスクリプトを「破損」として
  // 拒否しないことを確認する。拒否されると、ユーザーはライブラリ画面からそのアーティファクトを削除できなくなる。
  it('accepts a generated_ui_state-only journal as a legal removal target', async () => {
    // The property gate widened the library guard's accepted shape: a
    // transcript whose only non-artifact records are non-conversation
    // system subtypes reconstructs no message, and the guard must treat
    // it as side-records-only, not corrupt (review round-5 deferred pin).
    //
    // 日本語
    // プロパティを使う判定により、ライブラリが受け入れる形式が広がりました。
    // 成果物以外のレコードが会話を持たない system のサブタイプだけなら、
    // メッセージを一件も再構築しません。この場合は破損扱いにせず、
    // 補助レコード専用の形として扱います（レビュー第 5 ラウンドで保留した検証）。
    const a = persistedArtifact('https://example.com/uistate-lib-a');
    const b = persistedArtifact('https://example.com/uistate-lib-b');
    const uiState: ChatRecord = {
      uuid: 'ui-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'generated_ui_state',
      cwd: root,
      version: '1.0.0',
      systemPayload: {} as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      uiState,
      { ...artifactEventRecord([a, b]), parentUuid: null },
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 2);

    const removed = await service.removeSessionArtifactsForLibrary(
      SESSION_ID,
      [a.id],
      {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      },
    );

    expect(removed).toEqual([a.id]);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  it('does not heal a correct sidecar from a conversation-less transcript with an unvalidatable record', async () => {
    // readAllRecords returns raw, unvalidated records: a record with an
    // unknown type is dropped only later by the validator, so the raw
    // array is not all-system even though the transcript has no
    // conversation. The load funnel must still route it through the
    // helper's shape gate (refuse) — the uncapped seed would rebuild from
    // an empty active set and heal the correct count to zero, while the
    // projection funnel refuses (review round-4 R4-1).
    //
    // 日本語
    // readAllRecords は検証していない生のレコードを返します。
    // 未知の type を持つレコードを除くのは後段のバリデーターなので、
    // 会話記録に会話がなくても、生の配列は system のレコードだけではありません。
    // 読み込み経路でもこの形を補助処理の形式判定に通し、
    // 初期化を拒否する必要があります。上限を設けない経路が空のアクティブ集合から再構築すると、
    // 正しい件数を誤って 0 に直してしまいます。
    // 復元データの経路では拒否します（レビュー第 4 ラウンド R4-1）。
    const a = persistedArtifact('https://example.com/unvalid-a');
    const b = persistedArtifact('https://example.com/unvalid-b');
    const c = persistedArtifact('https://example.com/unvalid-c');
    // 【補足】下の unknownType は、未来のバージョンが追加した（このコードが知らない）type のレコードの模擬。
    // 検証（validator）で後から捨てられるが、生の配列には残るため「会話なし」の判定を惑わせる。
    // 期待: loadSession() でも readRestoreProjection() でも、正しい既存値 3 を書き換えない。
    const unknownType = {
      uuid: 'bad-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:02.000Z',
      type: 'brand_new_record_type',
      cwd: root,
      version: '1.0.0',
    } as unknown as ChatRecord;
    writeTranscript([
      { ...artifactEventRecord([a, b, c]), parentUuid: null },
      unknownType,
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 3);

    await service.loadSession(SESSION_ID);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      3,
    );

    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      3,
    );
  });

  it('does not heal a correct sidecar when the unvalidatable record has an invalid identity', async () => {
    // Same R4-1 branch with the other validator drop: a non-string uuid.
    //
    // 日本語
    // 同じ R4-1 の分岐を、バリデーターが除くもう一つの形式で確認します。uuid が文字列ではありません。
    const a = persistedArtifact('https://example.com/baduuid-a');
    const invalidIdentity = {
      uuid: 42,
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:02.000Z',
      type: 'user',
      cwd: root,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'x' }] },
    } as unknown as ChatRecord;
    writeTranscript([
      { ...artifactEventRecord([a]), parentUuid: null },
      invalidIdentity,
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 1);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  it('does not heal a correct sidecar when metadata reconstructs a message beside an unvalidatable record', async () => {
    // custom_title/session_source/session_model reconstruct messages, so
    // messages.length is not "has a conversation": with a validator-dropped
    // record alongside, the raw array is not all-system either. Dispatch
    // must key on a real conversation turn; otherwise the uncapped branch
    // rebuilds from an active set that selects nothing and heals 2 to 0
    // (review round-5 R4-1 reopened). The load funnel's shape-gate refusal
    // keeps the last known good count.
    //
    // 日本語
    // custom_title、session_source、session_model からもメッセージを再構築します。
    // そのため messages.length だけで、会話の有無を判定できません。
    // バリデーターが除くレコードが混ざると、生の配列は system だけでもなくなります。
    // 初期化の経路は、実際の会話ターンの有無で選ぶ必要があります。
    // そうしないと上限のない分岐が何も選ばないアクティブ集合を再構築し、正しい 2 を 0 に変えます。
    // レビュー第 5 ラウンドで再度指摘した R4-1 です。読み込み側が形式を理由に拒否するので、
    // 最後に確認した正しい件数が残ります。
    const a = persistedArtifact('https://example.com/title-unvalid-a');
    const b = persistedArtifact('https://example.com/title-unvalid-b');
    const title: ChatRecord = {
      uuid: 'title-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        customTitle: 'Pre-prompt',
      } as unknown as ChatRecord['systemPayload'],
    };
    const unknownType = {
      uuid: 'bad-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:02.000Z',
      type: 'brand_new_record_type',
      cwd: root,
      version: '1.0.0',
    } as unknown as ChatRecord;
    writeTranscript([
      title,
      { ...artifactEventRecord([a, b]), parentUuid: null },
      unknownType,
    ]);
    // Preset above the delivery: the load funnel's shape-gate refusal
    // keeps the last known good count (5) — the dispatch distinction is
    // observable precisely because the preset differs from the delivery
    // (a messages.length dispatch would rebuild and heal to 2). The
    // projection seed also leaves the correct count alone for this
    // damaged shape.
    //
    // 日本語
    // 配信件数より大きい値を事前に設定します。読み込み経路は形式を理由に拒否し、
    // 最後に確認した正しい件数 5 を残します。
    // 事前設定値が配信件数と異なるため、経路の違いを観測できます。
    // messages.length で経路を決めると、再構築して件数を 2 に変えます。
    // 復元データを使う初期化も、この破損した形式では
    // 正しい件数を変更しません。
    writeSessionArtifactSummarySidecar(sidecarPath, 5);

    await service.loadSession(SESSION_ID);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      5,
    );

    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      5,
    );
  });

  it('refuses the projection seed for an empty transcript with an existing sidecar', async () => {
    // Funnel-level pin: an empty transcript builds no projection, so the
    // defined-projection gate skips the seed and leaves the existing count
    // alone (review round-4 R4-4; the helper's empty-records guard is
    // defense-in-depth for the load funnel).
    //
    // 日本語
    // 経路全体の検証です。空の会話記録から復元データは作られません。
    // 復元データが必要な判定によって初期化を飛ばし、既存の件数を
    // 保ちます（レビュー第 4 ラウンド R4-4）。
    // 補助処理にも空のレコード配列の検査があり、読み込み経路で二重に保護します。
    writeFileSync(transcriptPath, '', 'utf8');
    writeSessionArtifactSummarySidecar(sidecarPath, 3);

    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      3,
    );
  });

  // 【補足】cwd が別プロジェクトのディレクトリを指すトランスクリプトは、このプロジェクトのセッションではない
  // （所有者が違う）ので、復元データも作られずサイドカーも書かれない。
  it('refuses the projection seed for a foreign-project transcript', async () => {
    // Funnel-level pin: the reader's first-record ownership validation
    // yields no projection for a foreign transcript, so the gate skips the
    // seed (review round-4 R4-4; the helper's ownership guard is
    // defense-in-depth for the load funnel).
    //
    // 日本語
    // 経路全体の検証です。読み取り側の所有者の検証により、
    // 別のセッションに属する会話記録から復元データを作らず、初期化を飛ばします
    // （レビュー第 4 ラウンド R4-4）。補助処理でも所有者を検証します。
    // 補助処理にも空のレコード配列の検査があり、読み込み経路で二重に保護します。
    const a = persistedArtifact('https://example.com/foreign-a');
    const foreign = {
      ...artifactEventRecord([a]),
      parentUuid: null,
      cwd: path.join(tmpdir(), 'foreign-project-root'),
    };
    writeTranscript([foreign]);

    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });

    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  it('refuses the projection seed from a partial transcript read', async () => {
    // A truncated last line makes the reader's parse incomplete
    // (sourcesUnavailable); the projection seed's authority gate refuses
    // to overwrite the correct count with the narrowed delivery.
    //
    // 日本語
    // 最終行が途中で切れていると、読み取り側の解析は不完全になります（sourcesUnavailable）。
    // 復元データからの初期化は、読み取り内容を確定できないため、
    // 配信件数が減っていても既存の正しい件数を上書きしません。
    const a = persistedArtifact('https://example.com/partial-a');
    const b = persistedArtifact('https://example.com/partial-b');
    const title: ChatRecord = {
      uuid: 'title-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        customTitle: 'Partial',
      } as unknown as ChatRecord['systemPayload'],
    };
    // 【補足】最終行 '{"uuid":"trunc","type":"sys' は JSON として閉じていない＝書き込み途中でプロセスが
    // 落ちた等で途切れた行を再現している。
    writeFileSync(
      transcriptPath,
      `${JSON.stringify(title)}\n` +
        `${JSON.stringify({ ...artifactEventRecord([a, b]), parentUuid: 'title-1' })}\n` +
        '{"uuid":"trunc","type":"sys',
      'utf8',
    );
    writeSessionArtifactSummarySidecar(sidecarPath, 5);

    const projection = await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });

    expect(projection?.runtime.sourcesUnavailable).toBe(true);
    // The refusal gates the sidecar write only: the projection still
    // delivers the artifacts its index parsed (the torn line is dropped).
    //
    // 日本語
    // 拒否するのは補助ファイルへの書き込みだけです。復元データは
    // 索引で解析した成果物を配信し、途中で切れた行だけを除きます。
    expect(projection?.runtime.artifactSnapshot?.artifacts).toHaveLength(2);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      5,
    );
  });

  it('refuses the load seed from a partial transcript read', async () => {
    // The load funnel threads onIncompleteRead into sourceReadComplete; a
    // truncated last line makes the read non-authoritative, so the seed
    // must refuse and leave the existing sidecar alone (review round-4
    // R4-5, re-anchored to the load funnel after round 6).
    //
    // 日本語
    // 読み込み経路は onIncompleteRead を sourceReadComplete に反映します。
    // 最終行が途中で切れている場合は読み取り結果を確定できないので、
    // 初期化を拒否して既存の補助ファイルを残します（レビュー第 4 ラウンド R4-5）。
    // 第 6 ラウンドの後、読み込み経路の検証に位置付け直しました。
    const a = persistedArtifact('https://example.com/partial-load-a');
    const b = persistedArtifact('https://example.com/partial-load-b');
    const title: ChatRecord = {
      uuid: 'title-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        customTitle: 'Partial load',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeFileSync(
      transcriptPath,
      `${JSON.stringify(title)}\n` +
        `${JSON.stringify({ ...artifactEventRecord([a, b]), parentUuid: 'title-1' })}\n` +
        '{"uuid":"trunc","type":"sys',
      'utf8',
    );
    writeSessionArtifactSummarySidecar(sidecarPath, 5);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      5,
    );
  });

  it('seeds the projection from a complete read despite a damaged sources snapshot', async () => {
    // A damaged session_sources_snapshot sets sourcesUnavailable even on a
    // complete read, but it does not narrow artifact delivery. The load
    // seed keys on read completeness (sourceReadComplete) and proceeds; the
    // projection seed must key on the same signal, not the broader
    // sourcesUnavailable, or the two funnels disagree on the same journal
    // (review round-8 deferred finding).
    //
    // 日本語
    // 壊れた session_sources_snapshot は読み取り自体が完了しても sourcesUnavailable を設定しますが、
    // 成果物の配信範囲は狭まりません。読み込みからの初期化は
    // sourceReadComplete で読み取りの完了を判定し、処理を続けます。
    // 復元データからの初期化も同じ値を参照する必要があります。
    // より広い状態を表す sourcesUnavailable を使うと、同じジャーナルで二つの経路の判断が食い違います
    // （レビュー第 8 ラウンドの保留事項）。
    const a = persistedArtifact('https://example.com/damaged-sources-a');
    const b = persistedArtifact('https://example.com/damaged-sources-b');
    const sourceRecord: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    const damagedSnapshot: ChatRecord = {
      uuid: 'sources-snap-1',
      parentUuid: 'source-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.250Z',
      type: 'system',
      subtype: 'session_sources_snapshot',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        version: 1,
        revision: -1,
        sources: [],
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      sourceRecord,
      damagedSnapshot,
      { ...artifactEventRecord([a, b]), parentUuid: 'source-1' },
    ]);

    // 【補足】前半は loadSession() 経路で 2 件に初期化されることを確認。後半はサイドカーをわざと 5 に戻してから
    // readRestoreProjection() 経路で開き、sourcesUnavailable=true でも同じく 2 に直る（両経路が一致する）ことを確認。
    const loaded = await service.loadSession(SESSION_ID);
    expect(loaded?.artifactSnapshot?.artifacts.length).toBe(2);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );

    writeSessionArtifactSummarySidecar(sidecarPath, 5);
    const projection = await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(projection?.runtime.sourcesUnavailable).toBe(true);
    expect(projection?.runtime.artifactSnapshot?.artifacts.length).toBe(2);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  it('refuses the projection seed when the history chain has a gap', async () => {
    // The historyGaps authority gate: a broken active chain can orphan
    // artifact events off the branch and undercount, so the seed keeps the
    // correct sidecar. This is the projection gate that lacked a dedicated
    // pin until review round 8.
    //
    // 日本語
    // historyGaps に基づく信頼性の判定を検証します。アクティブな連鎖が切れると、
    // 分岐から外れた成果物のイベントを数えられず、過少な件数になるため、
    // 初期化では正しい補助ファイルを残します。復元データのこの判定には、
    // レビュー第 8 ラウンドまで専用の検証がありませんでした。
    const a = persistedArtifact('https://example.com/gap-a');
    const b = persistedArtifact('https://example.com/gap-b');
    const title: ChatRecord = {
      uuid: 'title-1',
      parentUuid: 'missing-parent',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        customTitle: 'Gap',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([
      title,
      { ...artifactEventRecord([a, b]), parentUuid: 'title-1' },
    ]);
    writeSessionArtifactSummarySidecar(sidecarPath, 5);

    const projection = await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });

    expect(projection).toBeDefined();
    expect(projection?.runtime.apiHistory.length).toBe(0);
    expect(projection?.runtime.historyGaps?.length).toBeGreaterThan(0);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      5,
    );
  });

  it('never pays an auxiliary read in the projection funnel', async () => {
    // The projection funnel counts the artifactSnapshot its own selective
    // read already delivers — no full parse on either branch (review
    // round-6 R6-1: count and delivery share one source). A conversation
    // projection is skipped entirely; a side-records projection is counted
    // from its delivery (the metadata-only selector includes the
    // null-parented event, so it is delivered and seeded). The pin targets
    // the load-funnel entry points a full-parse fallback would call —
    // loadSession is reachable from the projection path (readAllRecords
    // alone is not, since the selective read lives in the transcript
    // reader), so a regression that re-routes the seed through the load
    // funnel turns this red (review round-8 deferred finding).
    //
    // 日本語
    // 復元データの生成経路では、選択読み取りがすでに配信する artifactSnapshot を数えます。
    // どちらの分岐でも全体を解析し直しません（レビュー第 6 ラウンド R6-1）。
    // 件数と配信は同じ情報源を使います。会話を含む復元データは
    // 初期化の対象から外し、補助レコードだけの復元データは配信内容から数えます。
    // メタデータ専用の選択処理が親を null とするイベントを含めるため、
    // そのイベントも配信して件数に入れます。この検証は、
    // 全体の解析を代替処理に使う場合に呼ばれる読み込み側の入り口を対象にします。
    // 復元データの経路から loadSession は呼び出せますが、
    // 選択読み取りは会話記録のリーダー内にあるため、readAllRecords だけを
    // 呼ぶ経路はありません。初期化を読み込み経路へ戻してしまう回帰に対し、
    // このテストは失敗します（レビュー第 8 ラウンドの保留事項）。
    const readSpy = vi.spyOn(
      service as unknown as {
        readAllRecords: (
          filePath: string,
          onIncompleteRead?: () => void,
        ) => Promise<ChatRecord[]>;
      },
      'readAllRecords',
    );
    // 【補足】readAllRecords（全件読み込み）と loadSession（読み込み経路）の両方にスパイを仕掛け、
    // projection 経路がどちらも呼ばないことを 2 つの形で確認する:
    // 1) 会話ありのセッション → 初期化自体をしない（サイドカー無しのまま）
    // 2) メタデータ＋アーティファクトだけのセッション → 配信内容から 1 件と数えて書く
    // mockClear() は各段階の前に呼び出し履歴をリセットするため。
    const loadSpy = vi.spyOn(service, 'loadSession');
    const a = persistedArtifact('https://example.com/spy-a');

    writeTranscript([userRecord(), artifactEventRecord([a])]);
    readSpy.mockClear();
    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(readSpy).not.toHaveBeenCalled();
    expect(loadSpy).not.toHaveBeenCalled();
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();

    const title: ChatRecord = {
      uuid: 'title-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'custom_title',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        customTitle: 'Pre-prompt session',
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([title, { ...artifactEventRecord([a]), parentUuid: null }]);
    readSpy.mockClear();
    const projection = await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });
    expect(projection).toBeDefined();
    expect(projection?.runtime.apiHistory.length).toBe(0);
    expect(readSpy).not.toHaveBeenCalled();
    expect(loadSpy).not.toHaveBeenCalled();
    // The metadata-only selector includes the null-parented event, so the
    // projection delivers it and the sidecar matches — still no read.
    //
    // 日本語
    // メタデータ専用の選択処理は、親が null のイベントも含めます。
    // 復元データはそれを配信し、補助ファイルも一致します。追加の読み取りはありません。
    expect(projection?.runtime.artifactSnapshot?.artifacts.length).toBe(1);
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
    readSpy.mockRestore();
    loadSpy.mockRestore();
  });

  // 【補足】会話ありのセッションでは projection 経路は初期化しない（サイドカーは作られない）。
  // 件数は ChatRecordingService の記録時と loadSession() 経路で付く、という役割分担の確認。
  it('does not seed through the projection for a session with a conversation', async () => {
    // Sessions with a conversation keep the selective read's zero-extra-I/O
    // contract; their count arrives via the loadSession funnel and the
    // recorder, not the projection read.
    //
    // 日本語
    // 会話のあるセッションでは、選択読み取り以外の入出力を追加しない条件を維持します。
    // 件数の記録は loadSession の経路と記録器で行い、
    // 復元データを読む経路では行いません。
    const a = persistedArtifact('https://example.com/projection-normal');
    writeTranscript([userRecord(), artifactEventRecord([a])]);

    await service.readRestoreProjection(SESSION_ID, {
      replay: { kind: 'none' },
    });

    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  it('seeds the archived sidecar for a metadata-bearing side-records archived session', async () => {
    // The archived funnel shares the dispatch: a creation-time record
    // reconstructs a message, so the capped helper seeds the archived
    // sidecar even though there is no conversation to load. (A pure
    // artifact-only transcript reconstructs nothing and is not seeded —
    // see the R5-1 case.)
    //
    // 日本語
    // アーカイブ用の経路にも同じ判定を使います。作成時のレコードからは
    // メッセージを再構築できるので、読み込む会話がなくても、
    // 上限付きの補助処理がアーカイブ側の補助ファイルを初期化します。
    // 成果物のレコードしかない記録からはメッセージを再構築できず、初期化しません。
    // R5-1 のケースを参照してください。
    const a = persistedArtifact('https://example.com/archived-side-only');
    const source: ChatRecord = {
      uuid: 'source-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:00.000Z',
      type: 'system',
      subtype: 'session_source',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        sourceType: 'web_shell',
      } as unknown as ChatRecord['systemPayload'],
    };
    // 【補足】トランスクリプトを書いた後に renameSync で `archive/` へ移し、アーカイブ済みセッションの状態を作る。
    // loadArchivedSession() の maxBytes は読み込むサイズの上限で、テストでは十分大きな値を渡している。
    writeTranscript([
      source,
      { ...artifactEventRecord([a]), parentUuid: null },
    ]);
    const archiveDir = path.join(path.dirname(transcriptPath), 'archive');
    mkdirSync(archiveDir, { recursive: true });
    renameSync(transcriptPath, path.join(archiveDir, `${SESSION_ID}.jsonl`));

    const loaded = await service.loadArchivedSession(SESSION_ID, {
      maxBytes: 10_000_000,
    });

    expect(loaded).toBeDefined();
    expect(
      readSessionArtifactSummarySidecar(archivedSidecarPath)?.artifactCount,
    ).toBe(1);
  });

  it('does not zero-heal a correct sidecar from an all-refused journal', async () => {
    // Every artifact record is refused (forward payload version): the
    // rebuild yields no snapshot, but the damage warnings must still reach
    // the seed gate — "no readable records" is not "no records".
    //
    // 日本語
    // ペイロードのバージョンが新しすぎるため、全ての成果物レコードが拒否されます。
    // 再構築はスナップショットを返しませんが、破損警告は初期化の判定まで届く必要があります。
    // レコードがあっても一件も読めない場合と、レコード自体がない場合を区別します。
    const a = persistedArtifact('https://example.com/refused-a');
    const unreadable: ChatRecord = {
      uuid: 'artifact-event-v3',
      parentUuid: 'user-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:01.000Z',
      type: 'system',
      subtype: 'session_artifact_event',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        v: 3,
        sessionId: SESSION_ID,
        sequence: 1,
        recordedAt: '2026-11-17T00:00:01.000Z',
        changes: [{ action: 'created', artifactId: a.id, artifact: a }],
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([userRecord(), unreadable]);
    writeSessionArtifactSummarySidecar(sidecarPath, 5);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      5,
    );
  });

  it('refuses a library removal on an all-refused journal', async () => {
    // Same damaged shape as the seed case: the mutation guard must see the
    // threaded warnings even though the rebuild yields no snapshot.
    //
    // 日本語
    // 初期化のテストと同じ破損形式です。再構築がスナップショットを返さなくても、
    // ライブラリの変更前の判定まで、引き継いだ警告を届ける必要があります。
    const a = persistedArtifact('https://example.com/library-refused-a');
    const unreadable: ChatRecord = {
      uuid: 'artifact-event-v3-library',
      parentUuid: 'user-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:01.000Z',
      type: 'system',
      subtype: 'session_artifact_event',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        v: 3,
        sessionId: SESSION_ID,
        sequence: 1,
        recordedAt: '2026-11-17T00:00:01.000Z',
        changes: [{ action: 'created', artifactId: a.id, artifact: a }],
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([userRecord(), unreadable]);
    writeSessionArtifactSummarySidecar(sidecarPath, 5);

    // 【補足】`await expect(promise).rejects.toMatchObject(...)` は、Promise が reject され、そのエラーが
    // code: 'session_transcript_corrupt' を持つことを確認する書き方（Java の assertThrows に相当）。
    // 削除が拒否されたので、サイドカーも 5 のまま変わらない。
    await expect(
      service.removeSessionArtifactsForLibrary(SESSION_ID, [a.id], {
        assertStorageUnchanged: async () => {},
        assertCanMutate: () => {},
      }),
    ).rejects.toMatchObject({ code: 'session_transcript_corrupt' });
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      5,
    );
  });

  it('does not seed from a journal with a discarded change entry', async () => {
    // 'skipped malformed artifact change' is change-level damage (the
    // artifact the change would create is missing from the rebuild), not
    // a per-artifact skip — the seed must refuse the journal.
    //
    // 日本語
    // 'skipped malformed artifact change' は、変更内容の単位の破損です。
    // 変更で作られるはずの成果物が再構築から欠けており、個別の成果物を意図的に除いたケースではありません。
    // このジャーナルでは初期化を見送る必要があります。
    const a = persistedArtifact('https://example.com/change-a');
    const damaged: ChatRecord = {
      uuid: 'artifact-event-damaged-change',
      parentUuid: 'user-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:02.000Z',
      type: 'system',
      subtype: 'session_artifact_event',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        v: 2,
        sessionId: SESSION_ID,
        sequence: 2,
        recordedAt: '2026-11-17T00:00:02.000Z',
        changes: [42],
      } as unknown as ChatRecord['systemPayload'],
    };
    writeTranscript([userRecord(), artifactEventRecord([a]), damaged]);
    writeSessionArtifactSummarySidecar(sidecarPath, 5);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      5,
    );
  });

  // 【補足】3 種類のアーティファクトで「復元可能か」の判定を確認する:
  // - link: 外部 URL のリンク → 数える
  // - legacy: 旧形式でローカル公開した html（プレビューのスナップショット情報なし）→ 復元時に除かれるので数えない
  // - preview: managedId と artifactType 'web_preview_snapshot'、ハッシュ値を持つ本物のプレビュー → 数える
  // 結果は 2 件。
  it('seeds the count a cold open restores, dropping legacy local-published html', async () => {
    const link = persistedArtifact('https://example.com/restore-link');
    const legacyUrl = 'file:///tmp/legacy-published/index.html';
    const legacy: PersistedSessionArtifact = {
      id: stableSessionArtifactId(SESSION_ID, `url:${legacyUrl}`),
      kind: 'html',
      storage: 'published',
      source: 'client',
      status: 'available',
      title: 'Legacy published page',
      url: legacyUrl,
      retention: 'restorable',
      clientRetained: true,
      createdAt: '2026-11-17T00:00:00.000Z',
      updatedAt: '2026-11-17T00:00:00.000Z',
    };
    const previewId = '8c5e8dc7-4d9c-4a52-a703-7391e9b42dad';
    const preview: PersistedSessionArtifact = {
      id: stableSessionArtifactId(SESSION_ID, `managed:preview-${previewId}`),
      kind: 'html',
      storage: 'published',
      source: 'tool',
      toolName: 'artifact',
      status: 'available',
      title: 'Real preview snapshot',
      managedId: `preview-${previewId}`,
      url: `file:///tmp/project/artifacts/snapshots/${previewId}/index.html`,
      metadata: {
        artifactType: 'web_preview_snapshot',
        'qwen.published.sha256': 'a'.repeat(64),
      },
      retention: 'restorable',
      clientRetained: true,
      createdAt: '2026-11-17T00:00:00.000Z',
      updatedAt: '2026-11-17T00:00:00.000Z',
    };
    writeTranscript([
      userRecord(),
      artifactEventRecord([link, legacy, preview]),
    ]);

    await service.loadSession(SESSION_ID);

    // The legacy local-published html is dropped on cold restore; the real
    // preview snapshot and the link stay counted.
    //
    // 日本語
    // 以前の形式でローカルに公開した html は新規の復元時に除かれます。
    // 実際のプレビューのスナップショットとリンクは、引き続き件数に含めます。
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  // 【補足】会話ありのアーカイブ済みセッションを開いた場合も、アーカイブ側（`archive/` 配下）に
  // サイドカーを作り、アクティブ側には作らないことを確認する。
  it('seeds the archived sidecar when an archived session is opened', async () => {
    const a = persistedArtifact('https://example.com/archived-seed');
    writeTranscript([userRecord(), artifactEventRecord([a])]);
    const archiveDir = path.join(path.dirname(transcriptPath), 'archive');
    mkdirSync(archiveDir, { recursive: true });
    renameSync(transcriptPath, path.join(archiveDir, `${SESSION_ID}.jsonl`));

    const loaded = await service.loadArchivedSession(SESSION_ID, {
      maxBytes: 10_000_000,
    });

    expect(loaded).toBeDefined();
    expect(
      readSessionArtifactSummarySidecar(archivedSidecarPath)?.artifactCount,
    ).toBe(1);
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  it('seeds from a session_artifact_snapshot record (the fork path)', async () => {
    // A fork's count comes solely from the seed reading the copied snapshot
    // record — no artifact event is involved.
    //
    // 日本語
    // 分岐コピーの件数は、複製したスナップショットのレコードを
    // 初期化処理で読むことだけで決まり、成果物のイベントは関与しません。
    const a = persistedArtifact('https://example.com/snapshot-a');
    const b = persistedArtifact('https://example.com/snapshot-b');
    const snapshotRecord: ChatRecord = {
      uuid: 'artifact-snapshot-1',
      parentUuid: 'user-1',
      sessionId: SESSION_ID,
      timestamp: '2026-11-17T00:00:01.000Z',
      type: 'system',
      subtype: 'session_artifact_snapshot',
      cwd: root,
      version: '1.0.0',
      systemPayload: {
        v: 2,
        sessionId: SESSION_ID,
        sequence: 1,
        recordedAt: '2026-11-17T00:00:01.000Z',
        artifacts: [a, b],
      },
    };
    // 【補足】session_artifact_snapshot はイベントの積み重ねではなく「その時点の全アーティファクト一覧」を
    // 1 レコードで持つ形。フォーク（セッション複製）時に元セッションの状態をこの形でコピーする。
    writeTranscript([userRecord(), snapshotRecord]);

    await service.loadSession(SESSION_ID);

    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });
});
