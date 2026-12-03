/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { ChatRecordingService } from './chatRecordingService.js';
import type {
  PersistedSessionArtifact,
  SessionArtifactEventRecordPayload,
  SessionArtifactSnapshotRecordPayload,
} from './session-artifact-persistence.js';
import {
  readSessionArtifactSummarySidecar,
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from './session-artifact-summary-sidecar.js';

// 【補足】このファイルの役割: ChatRecordingService（chatRecordingService.ts）が
// アーティファクト（artifact: セッション中に作られたリンクやファイル等の成果物）の
// イベント／スナップショットをジャーナル（<sessionId>.jsonl）へ記録する際に、
// 派生キャッシュである「件数サイドカー」（<sessionId>.artifacts.json、
// session-artifact-summary-sidecar.ts）も正しく更新するかを検証するテスト。
// サイドカーは packages/cli/src/serve/server/session-list.ts のセッション一覧が
// ジャーナル全体を読まずに件数を表示するために使う。
// 検証の柱は 2 つ:
//   1. 件数の反映（イベントの artifactCount / スナップショットの配列長）
//   2. 書き込み順序（ジャーナル追記が失敗したらサイドカーを書かない＝正本より先に派生を書かない）
// モックは使わず、実際の一時ディレクトリ（mkdtempSync）に書き込む結合寄りのテスト。

// 【補足】テスト用の固定セッション ID（UUID 形式）。ファイル名 <SESSION_ID>.jsonl などに使われる。
const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

// 【補足】永続化されたアーティファクト 1 件分のテストデータを作るヘルパー。
// スナップショットの artifacts 配列に入れ、その長さがサイドカーの件数になる。
function persistedArtifact(id: string): PersistedSessionArtifact {
  return {
    id,
    kind: 'link',
    storage: 'external_url',
    source: 'client',
    status: 'available',
    title: id,
    url: `https://example.com/${id}`,
    retention: 'restorable',
    clientRetained: true,
    createdAt: '2026-11-17T00:00:00.000Z',
    updatedAt: '2026-11-17T00:00:00.000Z',
  };
}

// 【補足】アーティファクト変更イベントのペイロードを作るヘルパー。
// artifactCount を省略すると「件数を持たない旧形式（legacy）のイベント」を再現する。
// `...(cond ? { artifactCount } : {})` は条件付きでプロパティを足す TypeScript/JS の定番イディオムで、
// undefined を明示的に入れるのではなく「キー自体を持たない」オブジェクトにしている。
const eventPayload = (
  artifactCount?: number,
): SessionArtifactEventRecordPayload => ({
  v: 2,
  sessionId: SESSION_ID,
  sequence: 1,
  recordedAt: '2026-11-17T00:00:00.000Z',
  changes: [],
  ...(artifactCount !== undefined ? { artifactCount } : {}),
});

// 【補足】スナップショット（その時点のアーティファクト一覧全体）のペイロードを作るヘルパー。
const snapshotPayload = (
  artifacts: PersistedSessionArtifact[],
): SessionArtifactSnapshotRecordPayload => ({
  v: 2,
  sessionId: SESSION_ID,
  sequence: 2,
  recordedAt: '2026-11-17T00:00:01.000Z',
  artifacts,
  tombstonedIds: [],
  stickyEphemeralIds: [],
});

describe('ChatRecordingService - artifact summary sidecar', () => {
  let root: string;
  let projectDir: string;
  let chatsDir: string;
  let sidecarPath: string;
  let service: ChatRecordingService;

  // 【補足】ChatRecordingService が参照する Config のメソッドだけを持つ簡易スタブ。
  // `as unknown as Config` は「一旦 unknown にしてから任意の型へ」変換する二段キャストで、
  // Java のような実装クラスを用意せずに必要最小限のメソッドだけでテストできるようにしている
  // （型安全性はテスト内でのみ緩める）。storage.getProjectDir() が chats ディレクトリの親になる。
  function makeConfig(): Config {
    return {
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
    } as unknown as Config;
  }

  // 【補足】各テストごとに新しい一時ディレクトリを作り、<root>/.qwen/projects/test-project/chats を用意する。
  // テスト間でファイルが残らないよう afterEach で丸ごと削除する。
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'qwen-recording-artifacts-'));
    projectDir = path.join(root, '.qwen', 'projects', 'test-project');
    chatsDir = path.join(projectDir, 'chats');
    mkdirSync(chatsDir, { recursive: true });
    sidecarPath = sessionArtifactSummarySidecarPath(chatsDir, SESSION_ID);
    service = new ChatRecordingService(makeConfig(), undefined, false);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】イベントに artifactCount があれば、その値がそのままサイドカーに書かれることを確認する。
  it('refreshes the sidecar from the event payload count', async () => {
    await service.recordSessionArtifactEvent(eventPayload(3));
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      3,
    );
  });

  // 【補足】0 件は「件数なし（undefined）」とは別物。全削除後に 0 を書かないと一覧に古い件数が残るため検証する。
  it('writes a zero count when the event reports all artifacts removed', async () => {
    await service.recordSessionArtifactEvent(eventPayload(0));
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      0,
    );
  });

  // 【補足】件数を持たない旧形式イベントでは、件数が不明なのでサイドカーを新規作成しない。
  it('does not create a sidecar for legacy events without a count', async () => {
    await service.recordSessionArtifactEvent(eventPayload());
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  it('preserves an existing sidecar across legacy events without a count', async () => {
    // An older daemon (or a run of count-less events) continuing a session
    // must not erase the count the list already shows.
    //
    // 日本語
    // 古いデーモンがセッションを続ける場合や、件数を含まないイベントが続く場合も、
    // 一覧ですでに表示している件数を消してはいけません。
    writeSessionArtifactSummarySidecar(sidecarPath, 4);
    await service.recordSessionArtifactEvent(eventPayload());
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      4,
    );
  });

  // 【補足】スナップショットでは artifacts 配列の要素数（ここでは 2）が件数として書かれる。
  it('refreshes the sidecar from the snapshot artifact list', async () => {
    await service.recordSessionArtifactSnapshot(
      snapshotPayload([persistedArtifact('a'), persistedArtifact('b')]),
    );
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      2,
    );
  });

  // 【補足】スナップショットで 2 件が書かれた後、後続イベントの件数（1）で上書きされること。
  // 「最後に記録されたもの」が反映されることを確認する。
  it('lets a later event update the snapshot-seeded count', async () => {
    await service.recordSessionArtifactSnapshot(
      snapshotPayload([persistedArtifact('a'), persistedArtifact('b')]),
    );
    await service.recordSessionArtifactEvent(eventPayload(1));
    expect(readSessionArtifactSummarySidecar(sidecarPath)?.artifactCount).toBe(
      1,
    );
  });

  it('does not write the sidecar when the journal append fails', async () => {
    // Block the chats dir so the strict append rejects. No sidecar
    // assertion here: with the directory blocked the derived write can
    // never land under ANY order, so an absence check would be vacuous
    // (the order-discriminating fixtures below keep the sidecar path
    // writable).
    //
    // 日本語
    // chats ディレクトリへの書き込みを妨げ、失敗を返す追記処理が拒否されるようにします。
    // ここでは補助ファイルを検証しません。ディレクトリに書けなければ、
    // どちらの順で書き込んでも補助ファイルが作られず、ファイルの不在で順序を確認できないためです。
    // 順序を判別する下のフィクスチャーでは、
    // 補助ファイルのパスには書き込めるようにします。
    // 【補足】chats ディレクトリを削除し、同名の「通常ファイル」を置く。
    // これで chats 配下への書き込みはすべて失敗し、record* は reject（例外）になる。
    rmSync(chatsDir, { recursive: true, force: true });
    writeFileSync(chatsDir, 'not a directory');
    await expect(
      service.recordSessionArtifactEvent(eventPayload(3)),
    ).rejects.toThrow();
  });

  it('does not write the sidecar ahead of a failing journal append', async () => {
    // Occupy the journal path with a directory: the strict append rejects
    // while the sidecar path stays writable. A sidecar written BEFORE the
    // append would land here, so the absence assertion pins the order
    // (the blocked-dir fixture above cannot distinguish order).
    //
    // 日本語
    // ジャーナルのパスにディレクトリを置き、追記を失敗させます。
    // 補助ファイルのパスには書き込めるので、補助ファイルを追記より先に書く実装なら
    // ファイルが作成されます。その不在を検証すれば、処理順を確認できます。
    // 上のようにディレクトリ全体へ書けないケースでは、順序を判別できません。
    mkdirSync(path.join(chatsDir, `${SESSION_ID}.jsonl`));
    await expect(
      service.recordSessionArtifactEvent(eventPayload(3)),
    ).rejects.toThrow();
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });

  it('does not write the snapshot sidecar ahead of a failing journal append', async () => {
    // Mirror of the event-path order witness for the snapshot write.
    //
    // 日本語
    // イベント書き込み側と同じ方法で、スナップショット書き込みの順序を確認します。
    mkdirSync(path.join(chatsDir, `${SESSION_ID}.jsonl`));
    await expect(
      service.recordSessionArtifactSnapshot(
        snapshotPayload([persistedArtifact('a'), persistedArtifact('b')]),
      ),
    ).rejects.toThrow();
    expect(readSessionArtifactSummarySidecar(sidecarPath)).toBeUndefined();
  });
});
