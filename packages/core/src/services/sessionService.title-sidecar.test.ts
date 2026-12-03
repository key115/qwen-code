/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import {
  ChatRecordingService,
  type ChatRecord,
} from './chatRecordingService.js';
import { SessionService } from './sessionService.js';
import {
  readSessionTitleSidecar,
  sessionTitleSidecarPath,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';

// 【補足】このファイルの役割: SessionService（sessionService.ts）が、タイトル用サイドカーファイル
// `<sessionId>.title.json`（session-title-sidecar.ts）を正しく読み書き・移動・削除するかの結合テスト。
// サイドカーは、トランスクリプト（`<sessionId>.jsonl`）の先頭が失われたとき
// （セッション途中で消えたファイルを作り直した場合など）でも、セッション一覧・検索・表示名に
// タイトルや最初のプロンプトのラベルを出し続けるための「控え」である。
// テストは実ファイルシステム（mkdtemp の一時ディレクトリ）を使い、モックは使わない。
// 検証観点: 一覧/表示名でのフォールバック、トランスクリプト側の優先、改名・フォーク・アーカイブ・
// 削除に伴うサイドカーの追従、別プロジェクトの値を返さないこと、読み取り失敗時の扱い、
// ChatRecordingService（書き手）と SessionService（読み手）の往復。

// 【補足】テスト用の固定セッション ID（UUID 形式）。SessionService は UUID 形式の ID を前提にする【推測】。
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

// 【補足】トランスクリプト 1 行分（ChatRecord）を作るファクトリ。uuid は乱数で一意化し、
// `fields` で必要な項目だけ上書きする。Partial<T> は「T の全プロパティを省略可能にした型」。
function record(
  type: ChatRecord['type'],
  fields: Partial<ChatRecord> = {},
): ChatRecord {
  return {
    uuid: `${type}-${Math.random().toString(16).slice(2)}`,
    parentUuid: null,
    sessionId: SESSION_ID,
    timestamp: '2026-01-01T00:00:00.000Z',
    type,
    cwd: '',
    version: '1.0.0',
    ...fields,
  };
}

describe('SessionService - title sidecar fallback', () => {
  let root: string;
  let service: SessionService;
  let transcriptPath: string;
  let sidecarPath: string;

  // 【補足】「先頭（head）を失った」トランスクリプトを書き出すヘルパー。多くのテストで最初の user
  // レコードを含めずに書くことで、タイトル情報をトランスクリプトから得られない状況を作る。
  // cwd を root に揃えるのは、SessionService が「このプロジェクトのセッションか」を cwd で判定するため。
  const writeHeadlessTranscript = (records: ChatRecord[]) => {
    writeFileSync(
      transcriptPath,
      `${records.map((r) => JSON.stringify({ ...r, cwd: root })).join('\n')}\n`,
      'utf8',
    );
  };

  // 【補足】テストごとに一時ディレクトリをプロジェクトルートとして SessionService を作り、
  // トランスクリプトのパスと、その隣のサイドカーのパスを求めておく。
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-title-fallback-'));
    service = new SessionService(root, {
      runtimeBaseDir: path.join(root, '.qwen'),
    });
    transcriptPath = service.getSessionTranscriptPath(SESSION_ID);
    mkdirSync(path.dirname(transcriptPath), { recursive: true });
    sidecarPath = sessionTitleSidecarPath(
      path.dirname(transcriptPath),
      SESSION_ID,
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('keeps the first-prompt label after the transcript lost its head', async () => {
    // No `user` record in the head: the shape left behind when a missing
    // transcript is recreated mid-session.
    //
    // 日本語
    // 先頭に user レコードがありません。
    // セッション途中で消えていた会話記録を作り直した後に残る形です。
    writeHeadlessTranscript([
      record('system', { subtype: 'ui_telemetry' }),
      record('tool_result'),
    ]);
    writeSessionTitleSidecar(sidecarPath, '处理 CI 报错与复验', 'prompt');

    // 【補足】source が 'prompt' のサイドカーは「最初のプロンプト」（item.prompt）として扱われ、
    // カスタムタイトル（customTitle）にはならないことを、一覧・単体取得・表示名の 3 経路で確認する。
    const listed = await service.listSessions();
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]!.prompt).toBe('处理 CI 报错与复验');
    expect(listed.items[0]!.customTitle).toBeUndefined();

    const item = await service.getSessionListItem(SESSION_ID);
    expect(item?.prompt).toBe('处理 CI 报错与复验');
    expect(await service.getSessionDisplayName(SESSION_ID)).toBe(
      '处理 CI 报错与复验',
    );
  });

  // 【補足】source が 'manual'（ユーザーが改名した名前）のサイドカーは、カスタムタイトルとして
  // 復元され、titleSource も 'manual' になることを確認する。
  it('restores a renamed session title from the sidecar', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionTitleSidecar(sidecarPath, 'CI 验证与复验', 'manual');

    expect(service.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: 'CI 验证与复验',
      source: 'manual',
    });
    expect(service.getSessionTitle(SESSION_ID)).toBe('CI 验证与复验');

    const listed = await service.listSessions();
    expect(listed.items[0]!.customTitle).toBe('CI 验证与复验');
    expect(listed.items[0]!.titleSource).toBe('manual');
  });

  // 【補足】優先順位の確認: トランスクリプトにまだ custom_title レコードが残っていれば、そちらが正
  // （より新しい情報）であり、サイドカーの古い名前より優先される。サイドカーはあくまで控え。
  it('prefers a title that is still present in the transcript', async () => {
    writeHeadlessTranscript([
      record('system', { subtype: 'ui_telemetry' }),
      record('system', {
        subtype: 'custom_title',
        systemPayload: { customTitle: '新名字', titleSource: 'manual' },
      }),
    ]);
    writeSessionTitleSidecar(sidecarPath, '旧名字', 'manual');

    expect(service.getSessionTitleInfo(SESSION_ID)).toEqual({
      title: '新名字',
      source: 'manual',
    });
    const listed = await service.listSessions();
    expect(listed.items[0]!.customTitle).toBe('新名字');
  });

  // 【補足】SessionService.renameSession()（ChatRecordingService が動いていないセッションを外から
  // 改名する経路）でも、サイドカーに 'manual' として保存されることを確認する。
  it('persists a rename made through the service fallback path', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);

    await expect(service.renameSession(SESSION_ID, '手动改名')).resolves.toBe(
      true,
    );
    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: '手动改名',
      source: 'manual',
    });
  });

  // 【補足】forkSession() にタイトルを渡すと、フォーク先セッション ID のサイドカーが 'manual' で作られる。
  it('writes the title sidecar for a forked session', async () => {
    writeHeadlessTranscript([
      record('user', {
        message: { role: 'user', parts: [{ text: '源会话' }] },
      }),
    ]);
    const forkId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

    await service.forkSession(SESSION_ID, forkId, { title: '分支标题' });

    expect(
      readSessionTitleSidecar(
        sessionTitleSidecarPath(path.dirname(transcriptPath), forkId),
      ),
    ).toMatchObject({ displayName: '分支标题', source: 'manual' });
  });

  // 【補足】アーカイブするとトランスクリプトと一緒にサイドカーも `archive/` 配下へ移動し、
  // アーカイブ解除で元に戻ることを確認する。移動し忘れると、アーカイブ後に名前が消える・
  // 元の場所に孤児ファイルが残る、といった不具合になる。
  it('moves the title sidecar through archive and unarchive', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionTitleSidecar(sidecarPath, 'CI 验证与复验', 'manual');
    const archivedSidecar = sessionTitleSidecarPath(
      path.join(path.dirname(transcriptPath), 'archive'),
      SESSION_ID,
    );

    const archived = await service.archiveSessions([SESSION_ID]);
    expect(archived.archived).toEqual([SESSION_ID]);
    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();
    expect(readSessionTitleSidecar(archivedSidecar)).toMatchObject({
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
    // The archived list must read the name from the archived sidecar, not a
    // hard-coded 'active' state.
    //
    // 日本語
    // アーカイブ一覧はアーカイブ側の補助ファイルから名前を読まなければなりません。
    // 固定の 'active' 状態を使ってはいけません。
    const archivedList = await service.listSessions({
      archiveState: 'archived',
    });
    expect(archivedList.items[0]!.customTitle).toBe('CI 验证与复验');
    const archivedItem = await service.getSessionListItem(
      SESSION_ID,
      'archived',
    );
    expect(archivedItem!.customTitle).toBe('CI 验证与复验');

    const unarchived = await service.unarchiveSessions([SESSION_ID]);
    expect(unarchived.unarchived).toEqual([SESSION_ID]);
    expect(readSessionTitleSidecar(archivedSidecar)).toBeUndefined();
    expect(readSessionTitleSidecar(sidecarPath)).toMatchObject({
      displayName: 'CI 验证与复验',
      source: 'manual',
    });
  });

  // 【補足】removeSession() でセッションを削除すると、アクティブ側とアーカイブ側の両方の
  // サイドカーが消えることを確認する（削除済みセッションの名前が残らないように）。
  it('drops the sidecar together with the session', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionTitleSidecar(sidecarPath, 'CI 验证与复验', 'manual');
    const archivedSidecar = sessionTitleSidecarPath(
      path.join(path.dirname(transcriptPath), 'archive'),
      SESSION_ID,
    );
    mkdirSync(path.dirname(archivedSidecar), { recursive: true });
    writeSessionTitleSidecar(archivedSidecar, '归档的旧名字', 'manual');

    await expect(service.removeSession(SESSION_ID)).resolves.toBe(true);
    expect(readSessionTitleSidecar(sidecarPath)).toBeUndefined();
    expect(readSessionTitleSidecar(archivedSidecar)).toBeUndefined();
  });

  // 【補足】アーカイブ先に同じ ID のトランスクリプトが既にある「競合」を resolveConflicts: true で
  // 解決する場合のテスト。サイドカーの調整（移動）はベストエフォートなので、それが失敗しても
  // 本体のアーカイブ処理は成功扱い（errors が空）でなければならない。
  // 手順: 1) アーカイブ先に同 ID の .jsonl を置いて競合を作る → 2) chmod 0o555 で archive ディレクトリを
  // 書き込み不可にしてサイドカー移動だけを失敗させる → 3) 結果を確認 → 4) finally で権限を戻す
  // （戻さないと afterEach の rmSync が削除に失敗する）。
  it('still reports a conflict archive as done when the sidecar move fails', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionTitleSidecar(sidecarPath, '冲突会话', 'manual');
    const archiveDir = path.join(path.dirname(transcriptPath), 'archive');
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(
      path.join(archiveDir, `${SESSION_ID}.jsonl`),
      `${JSON.stringify({
        ...record('system', { subtype: 'ui_telemetry' }),
        cwd: root,
      })}\n`,
      'utf8',
    );
    // The kept side has no sidecar, so the dropped one is renamed into a
    // directory that cannot accept it: only the reconcile step fails.
    //
    // 日本語
    // 保持する側に補助ファイルがないので、破棄する側のファイルを移動しようとします。
    // 移動先のディレクトリが受け付けないため、その調整段階だけが失敗します。
    chmodSync(archiveDir, 0o555);
    try {
      const result = await service.archiveSessions([SESSION_ID], {
        resolveConflicts: true,
      });
      expect(result.archived).toEqual([SESSION_ID]);
      expect(result.resolvedConflicts).toEqual([SESSION_ID]);
      expect(result.errors).toEqual([]);
    } finally {
      chmodSync(archiveDir, 0o755);
    }
  });

  // 【補足】タイトル無しでフォークしても、元セッションのサイドカーの名前がフォーク先に引き継がれる。
  // 元のトランスクリプトに先頭が無くても、名前を失わないための確認。
  it('carries the source sidecar into a fork made without a title', async () => {
    const headless = record('system', { subtype: 'ui_telemetry' });
    writeHeadlessTranscript([headless]);
    writeSessionTitleSidecar(sidecarPath, '无头的源会话', 'manual');
    const forkId = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';

    await service.forkSession(SESSION_ID, forkId);

    expect(
      readSessionTitleSidecar(
        sessionTitleSidecarPath(path.dirname(transcriptPath), forkId),
      ),
    ).toMatchObject({ displayName: '无头的源会话', source: 'manual' });
  });

  // 【補足】タイトル検索（完全一致の findSessionsByTitle と、大文字小文字を無視した前方一致の
  // findSessionTitlesByPrefix。/resume の補完などで使われる【推測】）もサイドカーの名前を見ることを確認する。
  it('finds a session whose name lives only in the sidecar', async () => {
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);
    writeSessionTitleSidecar(sidecarPath, 'CI 验证与复验', 'manual');

    const matches = await service.findSessionsByTitle('CI 验证与复验');
    expect(matches.map((item) => item.sessionId)).toEqual([SESSION_ID]);
    expect(await service.findSessionTitlesByPrefix('ci')).toContain(
      'CI 验证与复验',
    );
  });

  // 【補足】トランスクリプトの cwd が別プロジェクトを指す場合、そのセッションはこのプロジェクトのものでは
  // ないので、サイドカーがあっても表示名を返さない（他プロジェクトのプロンプト内容が漏れないように）。
  it('does not return another project prompt from the sidecar', async () => {
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        ...record('system', { subtype: 'ui_telemetry' }),
        cwd: path.join(tmpdir(), 'qwen-other-project'),
      })}\n`,
      'utf8',
    );
    writeSessionTitleSidecar(sidecarPath, '别的项目的 prompt', 'prompt');

    expect(await service.getSessionDisplayName(SESSION_ID)).toBeUndefined();
  });

  // 【補足】トランスクリプトのパスにディレクトリを作って、ファイルとしての読み取りを失敗させる。
  // その場合でもサイドカーの名前を表示名として返すことを確認する。
  it('returns the sidecar name when the transcript read fails', async () => {
    mkdirSync(transcriptPath, { recursive: true });
    writeSessionTitleSidecar(sidecarPath, '读失败仍保留', 'manual');

    expect(await service.getSessionDisplayName(SESSION_ID)).toBe(
      '读失败仍保留',
    );
  });

  // 【補足】書き手（ChatRecordingService）と読み手（SessionService）を同じファイルシステム上で
  // 往復させる E2E 的なテスト。片方だけをテストすると、パスの組み立て方がずれていても気付けないため。
  // Config は必要なメソッドだけを持つ偽オブジェクトを `as unknown as Config` で型を強制して渡している
  // （TypeScript の二段キャスト。Java のような実行時チェックは無く、型検査を黙らせるだけ）。
  it('drives the writer and the reader through one filesystem', async () => {
    const projectDir = path.dirname(path.dirname(transcriptPath));
    const recorder = new ChatRecordingService(
      {
        getSessionId: () => SESSION_ID,
        getProjectRoot: () => root,
        getCliVersion: () => '1.0.0',
        getModel: () => 'test-model',
        getAuthType: () => undefined,
        getApprovalMode: () => ApprovalMode.DEFAULT,
        getFastModel: () => undefined,
        isInteractive: () => false,
        getDebugMode: () => false,
        getResumedSessionData: () => undefined,
        storage: {
          getProjectDir: () => projectDir,
          getProjectTempDir: () => path.join(root, '.qwen', 'tmp'),
        },
      } as unknown as Config,
      undefined,
      /* writerLeaseRequired （書き込みリースを必須にするか） */ false,
    );

    recorder.recordUserMessage([{ text: '端到端 prompt' }]);
    await recorder.flush();
    // The writer's own transcript exists at the path the reader uses; losing
    // its head must leave the label the writer persisted.
    //
    // 日本語
    // ライター自身の会話記録は、リーダーが使うパスに存在します。
    // 先頭を読み取れなくなっても、ライターが保存したラベルは残る必要があります。
    writeHeadlessTranscript([record('system', { subtype: 'ui_telemetry' })]);

    const listed = await service.listSessions();
    expect(listed.items[0]!.prompt).toBe('端到端 prompt');
    const item = await service.getSessionListItem(SESSION_ID);
    expect(item!.prompt).toBe('端到端 prompt');
  });
});
