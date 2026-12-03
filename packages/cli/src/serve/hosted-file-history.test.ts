/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Part } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  assertHostedFileHistoryCapacity,
  canSettleHostedFileHistory,
  commitHostedFileHistory,
  dropPendingHostedFileHistoryTurn,
  HostedFileHistoryRefusedError,
  HOSTED_UUID,
  readHostedFileHistory,
  type HostedFileHistoryRecord,
  type HostedFileHistorySettleBlocker,
} from './hosted-file-history.js';

// 【補足】このファイルの役割: hosted-file-history.ts（Hosted ハーネスセッションのファイル履歴レコードを
// Session Store へ読み書きする永続化層）のテスト。ファイル履歴は Write/Edit ツールで変更したファイルの
// スナップショット（巻き戻し＝undo/rewind 用）と、処理途中のターン（pendingTurn）や undo（pendingUndo）の
// マーカー、完了した undo の受領記録（undoReceipts）を持つ。テストの観点は 4 つ:
//   1. readHostedFileHistory: 保存済みレコードの undo 受領記録を厳密に検証し、不正なら読み込みを拒否すること
//   2. assertHostedFileHistoryCapacity: ファイル変更を始める「前に」Store のインライン容量（64KiB）超過を予測して拒否すること
//   3. dropPendingHostedFileHistoryTurn: pendingTurn マーカーを所有ターンだけが破棄でき、他のデータは残ること
//   4. canSettleHostedFileHistory: 中断された（保留中の）ターンを安全に決着できるか判定し、できない理由（blocker）を正しく返すこと
// 本物の openManagedSession（ローカルのファイルベース Store）を使い、Store への永続化まで通しで確認する。

// 【補足】各テストで使う一時ディレクトリと、開いたマネージドセッション。

let root: string;
let session: ManagedSession;
// 【補足】各テストの前に、一時ディレクトリ上にローカルのリソースストアを作り、定義（'{}'）を公開して
// マネージドセッションを新規作成する。最後に user の会話記録を 1 件書き込んでいるのは、ファイル履歴の
// コミット時に「会話の最後のエントリ」を親（parentUuid）として参照するため（会話が空だとエラーになる）。
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'hosted-history-budget-'));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const ref = await resources.publish('managed-definition', Buffer.from('{}'));
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60000,
    create: { definitionRef: ref, rootSnapshotRef: ref, createdBy: 'test' },
  });
  await session.sink.write({
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    type: 'user',
    cwd: root,
    version: 'test',
    message: { role: 'user', parts: [{ text: 'write files' }] },
  });
});
afterEach(async () => {
  await session.close();
  await rm(root, { recursive: true, force: true });
});

// 【補足】count 個の追跡ファイルを持つファイル履歴レコードを作るヘルパー。
// ファイル名は約 65 文字（'<番号>-xxx…x.txt'）にして、件数に応じてレコードの JSON サイズが大きくなるようにしている
// （容量テストで件数とサイズを対応付けるため）。
//   - snapshots: スナップショット 1 件。全ファイルのバックアップ情報（backupFileName: null）を持つ
//   - files: 各ファイルの現在の状態。exists が true なら指紋（digest と mode）、false なら null（ファイルが存在しない）
// Array.from({ length: count }, fn) は長さ count の配列を fn で生成する書き方、
// Object.fromEntries は [キー, 値] の配列からオブジェクト（Java の Map 相当）を作る。
function history(count: number, exists: boolean): HostedFileHistoryRecord {
  const names = Array.from(
    { length: count },
    (_, index) => `${index}-${'x'.repeat(60)}.txt`,
  );
  return {
    schemaVersion: 1,
    pendingTurn: null,
    pendingUndo: null,
    state: {
      ownerSessionId: session.authority.sessionHeader.sessionKey.sessionId,
      snapshots: [
        {
          promptId: randomUUID(),
          timestamp: '2026-09-30T00:00:00.000Z',
          trackedFileBackups: Object.fromEntries(
            names.map((file) => [
              file,
              {
                backupFileName: null,
                version: 1,
                backupTime: '2026-09-30T00:00:00.000Z',
              },
            ]),
          ),
        },
      ],
      files: Object.fromEntries(
        names.map((file) => [
          file,
          exists ? { digest: `sha256:${'a'.repeat(64)}`, mode: 0o644 } : null,
        ]),
      ),
    },
  };
}

async function persistRaw(record: Record<string, unknown>) {
  // The production writer wraps the hosted fields around a reader-facing
  // record; the commit-time fence refuses an envelope without one.
  // 本番の書き込み処理は、Hosted 固有のフィールドを「読み手向けの会話記録（record）」で包んで保存する。
  // コミット時の検査（fence）はそれが無い封筒（envelope）を拒否する。
  // 【補足】persistRaw は commitHostedFileHistory を通さず、任意の（不正な形も含む）内容を Store に直接書き込むヘルパー。
  // 書き込み時の検証を迂回して「壊れたレコードが既に保存されている」状況を作り、読み込み側の検証をテストするのが目的。
  const previous = (await session.sink.project()).at(-1)!;
  const state = record['state'] as HostedFileHistoryRecord['state'];
  await session.authority.commitDomainRecord(
    {
      operation: 'commitFileHistory',
      commandId: randomUUID(),
      sessionKey: session.authority.sessionHeader.sessionKey,
      contentDigest: createHash('sha256')
        .update(JSON.stringify(record))
        .digest('hex'),
    },
    {
      domain: 'file_history',
      content: {
        ...record,
        record: {
          uuid: randomUUID(),
          parentUuid: previous.uuid,
          sessionId: session.authority.sessionHeader.sessionKey.sessionId,
          timestamp: new Date().toISOString(),
          type: 'system',
          subtype: 'file_history_snapshot',
          cwd: previous.cwd,
          version: previous.version,
          systemPayload: { snapshots: state.snapshots },
        },
      },
    },
    { class: 'trusted_entry' },
  );
}

// 【補足】undoReceipts フィールドが導入される前の古いレコード（フィールド自体が無い）も読めて、
// 空配列として補われることを検証する（後方互換性）。
it('accepts older records without receipts', async () => {
  const record = history(1, true);
  await persistRaw({ ...record });
  await expect(readHostedFileHistory(session)).resolves.toEqual({
    ...record,
    undoReceipts: [],
  });
});

// 【補足】保存済みの undo 受領記録（undoReceipts）が壊れている各パターンで、readHostedFileHistory が
// 具体的な理由付きのエラーで読み込みを拒否することを検証する。各要素は [不備の名前, 期待するエラー理由]。
// テスト本体は正常な受領記録を 1 件作り、switch で不備の名前に応じて 1 か所だけ壊してから persistRaw で保存する。
// 主な不備: 配列でない、余分・欠落フィールド、UUID v1〜v5 の小文字でない ID（v7 や大文字は不可）、
// 保持していないスナップショットを指す promptId、requestId の重複、追跡外・非正規形（'./' 付き）・重複のパス、
// '__proto__'（プロトタイプ汚染を狙う特殊なキー）、conflict（競合）なのに変更パスがある、
// pendingUndo と promptId が食い違う、など。
// 期待するエラー文の組み立て: リスト自体の不備なら 'receipts'、個々の不備なら 'receipt <添字>'
// （重複ケースは 2 件目＝添字 1 で検出される）。
// 壊れた記録をそのまま受け入れると、undo の結果をクライアントへ誤って報告したり、パスを使った処理で事故が起きうる。
it.each([
  ['null list', 'expected an array'],
  ['object list', 'expected an array'],
  [
    'null receipt',
    'expected exactly requestId, promptId, filesChanged and conflict',
  ],
  [
    'array receipt',
    'expected exactly requestId, promptId, filesChanged and conflict',
  ],
  [
    'missing field',
    'expected exactly requestId, promptId, filesChanged and conflict',
  ],
  [
    'extra field',
    'expected exactly requestId, promptId, filesChanged and conflict',
  ],
  ['invalid request ID', 'requestId must be a lowercase UUID v1-v5'],
  ['non-string request ID', 'requestId must be a lowercase UUID v1-v5'],
  ['v7 request ID', 'requestId must be a lowercase UUID v1-v5'],
  ['uppercase request ID', 'requestId must be a lowercase UUID v1-v5'],
  ['invalid prompt ID', 'promptId must be a lowercase UUID v1-v5'],
  ['v7 prompt ID', 'promptId must be a lowercase UUID v1-v5'],
  ['uppercase prompt ID', 'promptId must be a lowercase UUID v1-v5'],
  ['unknown prompt', 'promptId is not a retained snapshot'],
  ['duplicate request ID', 'requestId is duplicated'],
  ['non-boolean conflict', 'conflict must be a boolean'],
  ['non-array paths', 'filesChanged must be an array'],
  ['non-string path', 'filesChanged must contain only tracked paths'],
  ['untracked path', 'filesChanged must contain only tracked paths'],
  ['prototype path', 'filesChanged must contain only tracked paths'],
  ['noncanonical path', 'filesChanged must contain only tracked paths'],
  ['duplicate path', 'filesChanged contains duplicate paths'],
  ['changed conflict', 'conflict must have no changed paths'],
  ['mismatched pending prompt', 'promptId does not match pendingUndo'],
])('refuses persisted receipts with %s', async (fault, reason) => {
  const record = history(1, true);
  const file = Object.keys(record.state.files)[0];
  const receipt: Record<string, unknown> = {
    requestId: randomUUID(),
    promptId: record.state.snapshots[0].promptId,
    filesChanged: [file],
    conflict: false,
  };
  let undoReceipts: unknown = [receipt];
  switch (fault) {
    case 'null list':
      undoReceipts = null;
      break;
    case 'object list':
      undoReceipts = {};
      break;
    case 'null receipt':
      undoReceipts = [null];
      break;
    case 'array receipt':
      undoReceipts = [[]];
      break;
    case 'missing field':
      delete receipt['conflict'];
      break;
    case 'extra field':
      receipt['extra'] = true;
      break;
    case 'invalid request ID':
      receipt['requestId'] = 'not-a-uuid';
      break;
    case 'non-string request ID':
      receipt['requestId'] = 1;
      break;
    case 'invalid prompt ID':
      receipt['promptId'] = '';
      break;
    case 'v7 request ID':
      receipt['requestId'] = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
      break;
    case 'uppercase request ID':
      receipt['requestId'] = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
      break;
    case 'v7 prompt ID':
      receipt['promptId'] = record.state.snapshots[0].promptId =
        'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
      break;
    case 'uppercase prompt ID':
      receipt['promptId'] = record.state.snapshots[0].promptId =
        'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
      break;
    case 'unknown prompt':
      receipt['promptId'] = randomUUID();
      break;
    case 'duplicate request ID':
      undoReceipts = [receipt, receipt];
      break;
    case 'non-boolean conflict':
      receipt['conflict'] = 'false';
      break;
    case 'non-array paths':
      receipt['filesChanged'] = file;
      break;
    case 'non-string path':
      receipt['filesChanged'] = [null];
      break;
    case 'untracked path':
      receipt['filesChanged'] = ['missing.txt'];
      break;
    case 'prototype path':
      receipt['filesChanged'] = ['__proto__'];
      break;
    case 'noncanonical path':
      receipt['filesChanged'] = [`./${file}`];
      break;
    case 'duplicate path':
      receipt['filesChanged'] = [file, file];
      break;
    case 'changed conflict':
      receipt['conflict'] = true;
      break;
    case 'mismatched pending prompt':
      record.pendingUndo = {
        requestId: receipt['requestId'] as string,
        promptId: randomUUID(),
      };
      break;
    default:
      throw new Error(`Unknown receipt fault: ${fault}`);
  }
  await persistRaw({ ...record, undoReceipts });
  await expect(readHostedFileHistory(session)).rejects.toThrow(
    new Error(
      `Invalid Hosted file history undo ${fault.endsWith('list') ? 'receipts' : `receipt ${fault === 'duplicate request ID' ? 1 : 0}`}: ${reason}.`,
    ),
  );
});

// 【補足】undo API が受け付ける UUID の全バージョン（1〜5）と全バリアント（8, 9, a, b）の組み合わせ 20 通りを
// promptId / requestId に使ったレコードが、保存後も読み込めることを検証する。
// API の入口では受理したのに保存後の読み込みで拒否される、という食い違いが無いことを確認するため。
it('accepts every UUID version and variant admitted by the undo API', async () => {
  const record = history(1, false);
  const snapshot = record.state.snapshots[0];
  record.state.snapshots = [];
  record.undoReceipts = [];
  for (const version of ['1', '2', '3', '4', '5']) {
    for (const variant of ['8', '9', 'a', 'b']) {
      const promptId = `aaaaaaaa-aaaa-${version}aaa-${variant}aaa-aaaaaaaaaaaa`;
      const requestId = `bbbbbbbb-bbbb-${version}bbb-${variant}bbb-bbbbbbbbbbbb`;
      expect(HOSTED_UUID.test(promptId)).toBe(true);
      expect(HOSTED_UUID.test(requestId)).toBe(true);
      record.state.snapshots.push({ ...snapshot, promptId });
      record.undoReceipts.push({
        requestId,
        promptId,
        filesChanged: [],
        conflict: false,
      });
    }
  }
  await persistRaw({ ...record });
  await expect(readHostedFileHistory(session)).resolves.toEqual(record);
});

// 【補足】ファイルの現在状態が受領記録の時点から変わっていても（ここでは全ファイルが null＝削除済みに変化）、
// 過去の受領記録（累積の結果）と、pendingUndo と一致する受領記録がそのまま保持されることを検証する。
// '__proto__' という名前のファイルも通常のパスとして正しく扱えること（オブジェクトのプロトタイプと混同しないこと）も確認する。
it('retains cumulative outcomes and matching pending receipts across file state changes', async () => {
  const record = history(1, true);
  const snapshot = record.state.snapshots[0];
  const file = Object.keys(record.state.files)[0];
  snapshot.trackedFileBackups = Object.fromEntries([
    ...Object.entries(snapshot.trackedFileBackups),
    ['__proto__', snapshot.trackedFileBackups[file]],
  ]);
  record.state.files = Object.fromEntries([
    [file, null],
    ['__proto__', null],
  ]);
  record.state.snapshots.push({ ...snapshot, promptId: randomUUID() });
  const original = {
    requestId: randomUUID(),
    promptId: snapshot.promptId,
    filesChanged: ['__proto__', file],
    conflict: false,
  };
  record.undoReceipts = [
    original,
    { ...original, requestId: randomUUID(), filesChanged: [], conflict: true },
  ];
  record.pendingUndo = {
    requestId: original.requestId,
    promptId: original.promptId,
  };
  await persistRaw({ ...record });
  await expect(readHostedFileHistory(session)).resolves.toEqual(record);
});

// 【補足】存在しない（null の）ファイルは、Write/Edit の後に指紋（digest + mode）が入ってレコードが大きくなる。
// その成長分を事前に見込んで容量チェックすることを検証する。手順:
//   1. 160 個の存在しないファイルを持つレコードを保存 → この時点では 64KiB 未満
//   2. しかし assertHostedFileHistoryCapacity は「全ファイルに指紋が入った最悪ケース」を見積もるので拒否する
//   3. 実際に全ファイルへ指紋を入れて保存すると、確かに 64KiB を超える（見積もりが正しかった証拠）
// 事前に拒否しないと、ファイルを書き換えた後で履歴を保存できず、undo できない変更が生まれてしまう。
it('reserves fingerprint growth for absent files before Write/Edit effects', async () => {
  const record = history(160, false);
  record.pendingTurn = record.state.snapshots[0].promptId;
  await commitHostedFileHistory(session, record);
  expect(
    session.authority.domainRecord('file_history')!.recordRef.byteLength,
  ).toBeLessThan(65536);
  await expect(
    assertHostedFileHistoryCapacity(session, record),
  ).rejects.toBeInstanceOf(HostedFileHistoryRefusedError);
  record.state.files = Object.fromEntries(
    Object.keys(record.state.files).map((file) => [
      file,
      { digest: `sha256:${'a'.repeat(64)}`, mode: 0o644 },
    ]),
  );
  record.pendingTurn = null;
  await commitHostedFileHistory(session, record);
  expect(
    session.authority.domainRecord('file_history')!.recordRef.byteLength,
  ).toBeGreaterThan(65536);
});

// 【補足】pendingUndo がある場合、undo 完了後に「全ファイルを filesChanged に含む受領記録」が追加される分まで
// 容量を見積もることを検証する。境界をはさむ 2 つの件数で確認する:
//   - 115 件: 見積もりは許可し、実際に受領記録を追加して保存しても 64KiB 未満に収まる
//   - 125 件: 見積もりで拒否し、実際に追加すると 64KiB を超える（拒否が正しかったことの裏付け）
it.each([115, 125])(
  'budgets the undo receipt and pending envelope for %s files',
  async (count) => {
    const record = history(count, true);
    await commitHostedFileHistory(session, record);
    expect(
      session.authority.domainRecord('file_history')!.recordRef.byteLength,
    ).toBeLessThan(65536);
    record.pendingUndo = {
      requestId: randomUUID(),
      promptId: record.state.snapshots[0].promptId,
    };
    if (count === 115)
      await expect(
        assertHostedFileHistoryCapacity(session, record),
      ).resolves.toBeUndefined();
    else
      await expect(
        assertHostedFileHistoryCapacity(session, record),
      ).rejects.toBeInstanceOf(HostedFileHistoryRefusedError);
    record.undoReceipts = [
      {
        ...record.pendingUndo,
        filesChanged: Object.keys(record.state.files),
        conflict: false,
      },
    ];
    await commitHostedFileHistory(session, record);
    const size =
      session.authority.domainRecord('file_history')!.recordRef.byteLength;
    if (count === 115) expect(size).toBeLessThan(65536);
    else expect(size).toBeGreaterThan(65536);
  },
);

// 【補足】pendingTurn マーカーは、それを所有するターン（promptId が一致）だけが破棄できることを検証する。
// 別ターンからの破棄要求は無視され、所有ターンからの破棄では pendingTurn / pendingMessageId だけが消え、
// undo 受領記録とファイル状態（巻き戻しに必要なバックアップ情報）は残る。
it('drops a pending marker only for the Turn that owns it', async () => {
  const record = history(1, true);
  const owner = randomUUID();
  // A prepare-stage record: the pendingMessageId must not outlive the drop
  // (the wire shape rejects it without a pendingTurn), and the undo receipts
  // the drop never names must survive through the commit's merge.
  // 準備段階（prepare stage）のレコード。pendingMessageId は破棄後に残ってはならず（pendingTurn 無しでは
  // データ形式として拒否される）、破棄処理が指定しない undo 受領記録はコミット時のマージで引き継がれなければならない。
  const undoReceipts = [
    {
      requestId: randomUUID(),
      promptId: record.state.snapshots[0].promptId,
      filesChanged: Object.keys(record.state.files),
      conflict: false,
    },
  ];
  await commitHostedFileHistory(session, {
    ...record,
    pendingTurn: owner,
    pendingMessageId: randomUUID(),
    undoReceipts,
  });
  // A caller naming another Turn must not drop this Turn's marker: the
  // parked Turn still needs it to reconcile its resume.
  // 別のターンを指定した呼び出しで、このターンのマーカーを消してはならない。待機中（parked）のターンは、
  // 再開時の突き合わせ（reconcile）にそれを必要とする。
  await dropPendingHostedFileHistoryTurn(session, randomUUID());
  expect((await readHostedFileHistory(session))?.pendingTurn).toBe(owner);
  // The owning Turn's own drop lands — and only the markers move: the
  // tracked-file backups the rewind route reads must survive the rebuild.
  // 所有ターン自身による破棄は反映される。ただし動くのはマーカーだけで、巻き戻し（rewind）ルートが読む
  // 追跡ファイルのバックアップ情報は、レコードの作り直しを経ても残らなければならない。
  await dropPendingHostedFileHistoryTurn(session, owner);
  const dropped = await readHostedFileHistory(session);
  expect(dropped?.pendingTurn).toBeNull();
  expect(dropped?.pendingMessageId).toBeUndefined();
  expect(dropped?.undoReceipts).toEqual(undoReceipts);
  expect(dropped?.state).toEqual(record.state);
});

// 【補足】canSettleHostedFileHistory が「保留中のターンを決着できない理由（ground / blocker）」を正しく判定することのテスト群。
// 決着（settle）とは、プロセス停止などで中断されたターンについて、ツール呼び出しの結果がすべてそろっていると
// 確認し、ファイル履歴の保留マーカーを確定させること。条件を満たさないのに決着させると、ファイル変更と
// 会話履歴・チェックポイントの記録が食い違う。判定材料は 3 つ:
//   - ファイル履歴レコード（pendingUndo / pendingTurn / pendingMessageId）
//   - Authority のハーネス実行認可（harnessRunAuthorization。チェックポイントの identity・フェーズ・ツール項目）
//   - 会話履歴（sink に書かれた assistant / tool_result / user の記録）
describe('canSettleHostedFileHistory grounds', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】テスト用の保留中ターン ID と、そのターンで最後にモデルが出したメッセージの ID。
  const TURN = 'pending-turn';
  const MESSAGE = 'pending-message';

  const pendingRecord = (): HostedFileHistoryRecord => ({
    ...history(1, true),
    pendingTurn: TURN,
    pendingMessageId: MESSAGE,
  });

  // 【補足】pendingRecord: 決着判定の対象となる、保留中ターンとメッセージ ID を持つレコード。
  // mockAuthorization: LocalManagedSessionAuthority の harnessRunAuthorization をプロトタイプ上で差し替え
  // （vi.spyOn）、指定した認可結果を返させる。本物の認可状態を作るのは手間が大きいので、ここだけモックにしている。
  // `as never` は任意の値をどの型にも代入できるようにする型アサーション（テスト用の雑な値を通すため）。
  // runnableAuthorization: 「決着できる」正常な認可（results_ready フェーズ、対象メッセージのツール項目が settled）を返す。
  // 引数でチェックポイントの一部を上書きして、各不備を作る。
  const mockAuthorization = (authorization: unknown) =>
    vi
      .spyOn(LocalManagedSessionAuthority.prototype, 'harnessRunAuthorization')
      .mockResolvedValue(authorization as never);

  const runnableAuthorization = (checkpoint: Record<string, unknown> = {}) =>
    mockAuthorization({
      status: 'runnable',
      checkpoint: {
        identity: { promptId: TURN, turnId: TURN },
        continuation: { phase: 'results_ready' },
        tools: {
          items: [
            { modelMessageId: MESSAGE, state: 'settled', outcomeRef: {} },
          ],
        },
        ...checkpoint,
      },
    });

  // 【補足】project: 会話履歴に 1 件書き込むヘルパー。daemonPromptId でどのターンの記録かを示す（既定は TURN）。
  // call / result: ツール呼び出し（functionCall）とその結果（functionResponse）の Part を作る。ID で対応付けられる。
  const project = async (
    type: 'assistant' | 'tool_result' | 'user',
    uuid: string,
    parts: Part[],
    promptId: string = TURN,
  ) => {
    await session.sink.write({
      uuid,
      parentUuid: null,
      sessionId: session.authority.sessionHeader.sessionKey.sessionId,
      timestamp: new Date().toISOString(),
      model: 'test',
      type,
      cwd: root,
      version: 'test',
      daemonPromptId: promptId,
      message: { role: type === 'assistant' ? 'model' : 'user', parts },
    });
  };

  const call = (id: string): Part => ({
    functionCall: { id, name: 'read_file', args: {} },
  });
  const result = (id: string): Part => ({
    functionResponse: { id, name: 'read_file', response: {} },
  });

  // 【補足】判定パターンの表。各行は ground（期待する blocker。null なら決着可能）、detail（期待する詳細メッセージ）、
  // prepare（レコードやモック・会話履歴を不備のある状態にする準備関数）。判定順に並んでいる:
  //   pendingUndo あり → pendingTurn 無し → pendingMessageId 無し → 認可が runnable でない（initial / blocked_*）
  //   → チェックポイントの identity 不一致 → フェーズが results_ready でない → 対象メッセージのツール項目が無い
  //   → 会話履歴の最後の assistant が別メッセージ / 存在しない → ツール呼び出しが無い → 末尾に tool_result 以外がある
  //   → ツール呼び出し ID の重複 → 呼び出しと結果の ID が食い違う
  // 最後の行（ground: null）は、結果の順番が呼び出しと逆でも ID 集合が一致すれば決着できることを確認する。
  const grounds: Array<{
    ground: HostedFileHistorySettleBlocker | null;
    detail?: string;
    prepare: (record: HostedFileHistoryRecord) => unknown;
  }> = [
    {
      ground: 'undo_pending',
      prepare: (record) => {
        record.pendingUndo = { requestId: randomUUID(), promptId: TURN };
      },
    },
    {
      // A pending undo outranks the pending-turn counterpart conjunct on a
      // multi-fault record: the documented order pins undo first. Mutating
      // the check order turns this row red.
      // 複数の不備があるレコードでは、pending undo が pending turn 側の条件より優先される。文書化された順序が
      // undo を最初に固定している。判定順序を変える改変（mutation）をすると、この行が失敗する。
      ground: 'undo_pending',
      prepare: (record) => {
        mockAuthorization({ status: 'initial' });
        record.pendingUndo = {
          requestId: randomUUID(),
          promptId: 'mismatched-turn',
        };
        record.pendingTurn = 'mismatched-turn';
      },
    },
    {
      // The record parser refuses pendingMessageId without pendingTurn, so
      // the parser-legal shape of a no-pending-turn record clears both.
      // レコードのパーサーは pendingTurn 無しの pendingMessageId を拒否するので、pending turn が無いレコードの
      // 正しい形では両方を消す。
      ground: 'no_pending_turn',
      prepare: (record) => {
        record.pendingTurn = null;
        delete record.pendingMessageId;
      },
    },
    {
      ground: 'no_pending_message',
      prepare: (record) => {
        delete record.pendingMessageId;
      },
    },
    {
      ground: 'authorization_initial',
      prepare: () => mockAuthorization({ status: 'initial' }),
    },
    // 【補足】認可が 'blocked' の各理由について、blocker 名が `authorization_blocked_<理由>` となり、
    // 認可のメッセージが detail として渡されることを確認する行を map で 5 行生成する。
    // `as const` で配列要素をリテラル型にし、テンプレートリテラル型の blocker 名と型を合わせている。
    ...(
      [
        'missing_checkpoint',
        'missing_state',
        'opaque_state',
        'invalid_state',
        'identity_mismatch',
      ] as const
    ).map((reason) => ({
      ground: `authorization_blocked_${reason}` as const,
      detail: 'core detail',
      prepare: () =>
        mockAuthorization({
          status: 'blocked',
          reason,
          message: 'core detail',
        }),
    })),
    {
      ground: 'checkpoint_identity_mismatch',
      prepare: () =>
        runnableAuthorization({
          identity: { promptId: 'another-turn', turnId: TURN },
        }),
    },
    {
      ground: 'checkpoint_identity_mismatch',
      prepare: () =>
        runnableAuthorization({
          identity: { promptId: TURN, turnId: 'another-turn' },
        }),
    },
    {
      ground: 'phase_await_runtime',
      prepare: () =>
        runnableAuthorization({ continuation: { phase: 'await_runtime' } }),
    },
    {
      ground: 'pending_message_not_ready',
      prepare: () =>
        runnableAuthorization({
          tools: {
            items: [
              {
                modelMessageId: 'another-message',
                state: 'settled',
                outcomeRef: {},
              },
            ],
          },
        }),
    },
    {
      ground: 'assistant_mismatch',
      prepare: async () => {
        runnableAuthorization();
        await project('assistant', 'another-message', [call('c1')]);
        await project('tool_result', randomUUID(), [result('c1')]);
      },
    },
    {
      // The transcript carries no assistant row at all for the pending
      // turn: the absent row is its own blocker, not a uuid mismatch.
      // Mutating the `assistant === undefined` refusal off throws instead.
      // 会話履歴に保留中ターンの assistant 記録がまったく無い場合。記録が無いこと自体が独立した blocker であり、
      // uuid の不一致ではない。`assistant === undefined` での拒否を消す改変をすると、代わりに例外が投げられる。
      ground: 'pending_message_absent',
      prepare: async () => {
        runnableAuthorization();
      },
    },
    {
      // A foreign prompt's transcript rows must not satisfy this turn:
      // same message id and a matching tail, but projected under another
      // daemonPromptId. Mutating the daemonPromptId scope filter off
      // settles this clean, so the row pins the filter itself.
      // 別のプロンプト（ターン）の会話記録で、このターンの条件を満たしてはならない。メッセージ ID も末尾も一致するが、
      // 別の daemonPromptId で記録されている。daemonPromptId による絞り込みを消す改変をすると決着できてしまうので、
      // この行がその絞り込み自体を固定している。
      ground: 'pending_message_absent',
      prepare: async () => {
        runnableAuthorization();
        await project('assistant', MESSAGE, [call('c1')], 'foreign-turn');
        await project(
          'tool_result',
          randomUUID(),
          [result('c1')],
          'foreign-turn',
        );
      },
    },
    {
      ground: 'no_pending_tool_calls',
      prepare: async () => {
        runnableAuthorization();
        await project('assistant', MESSAGE, [{ text: 'noted' }]);
      },
    },
    {
      ground: 'unexpected_tail_item',
      prepare: async () => {
        runnableAuthorization();
        await project('assistant', MESSAGE, [call('c1')]);
        await project('user', randomUUID(), [{ text: 'interrupt' }]);
      },
    },
    {
      ground: 'duplicate_tool_call_id',
      prepare: async () => {
        runnableAuthorization();
        await project('assistant', MESSAGE, [call('c1'), call('c1')]);
        await project('tool_result', randomUUID(), [result('c1')]);
        await project('tool_result', randomUUID(), [result('c1')]);
      },
    },
    {
      ground: 'tool_results_mismatch',
      prepare: async () => {
        runnableAuthorization();
        await project('assistant', MESSAGE, [call('c1')]);
        await project('tool_result', randomUUID(), [result('c2')]);
      },
    },
    {
      ground: null,
      prepare: async () => {
        runnableAuthorization();
        await project('assistant', MESSAGE, [call('c1'), call('c2')]);
        await project('tool_result', randomUUID(), [result('c2')]);
        await project('tool_result', randomUUID(), [result('c1')]);
      },
    },
  ];

  // 【補足】表の各行について、prepare で状態を作ってから判定し、期待どおりの blocker（と detail）または null になることを検証する。
  // テスト名の `$ground` は、オブジェクト形式の it.each で各行の ground プロパティを埋め込む書式。
  it.each(grounds)(
    'names $ground when the pending turn cannot settle past it',
    async ({ ground, detail, prepare }) => {
      const record = pendingRecord();
      await prepare(record);
      await expect(
        canSettleHostedFileHistory(session, record),
      ).resolves.toEqual(ground === null ? null : { blocker: ground, detail });
    },
  );

  it('carries no detail when the blocked authorization has no message', async () => {
    // A blocked authorization whose sub-cause is parse-shaped carries no
    // human message; the settlement must leave detail absent rather than
    // mint a string out of the missing value. Mutating the
    // `=== undefined` guard off throws in the sanitizer instead.
    // 理由が解析系（parse-shaped）の blocked 認可は、人間向けメッセージを持たない。決着判定は、無い値から
    // 文字列をでっち上げず、detail を未設定のままにしなければならない。`=== undefined` のガードを消す改変をすると、
    // 代わりにサニタイザー（無害化処理）の中で例外が投げられる。
    mockAuthorization({ status: 'blocked', reason: 'missing_checkpoint' });
    const settle = await canSettleHostedFileHistory(session, pendingRecord());
    expect(settle).toEqual({
      blocker: 'authorization_blocked_missing_checkpoint',
      detail: undefined,
    });
    expect(settle?.detail).toBeUndefined();
  });

  it('strips and caps the blocked authorization detail', async () => {
    // The detail is Store-influenced free text riding into single-line
    // stderr tags: control characters go and the length is capped once, at
    // the point the detail is produced.
    // detail は Store の影響を受ける自由テキストで、1 行形式の stderr タグに乗る。そのため、detail が生成される地点で
    // 一度だけ、制御文字を取り除き長さを制限する。
    // 【補足】入力には改行、行区切り文字（U+2028）、偽のログ行（'qwen serve: forged'）、画面消去の ANSI エスケープ、
    // 文字の向きを反転させる制御文字（U+202E）、5000 文字の 'x' を混ぜている。ログ偽装（ログインジェクション）対策の検証。
    mockAuthorization({
      status: 'blocked',
      reason: 'invalid_state',
      message: `core detail\n\u2028qwen serve: forged\x1b[2J\u202e${'x'.repeat(5000)}`,
    });
    const settle = await canSettleHostedFileHistory(session, pendingRecord());
    // Strong oracle: the exact expected detail — the stripped ANSI
    // sequence leaves no residue, unsafe-class survivors became one space
    // each, and the cap binds at exactly 4096.
    // 強い判定（strong oracle）: 期待する detail を完全一致で比べる。除去された ANSI シーケンスは痕跡を残さず、
    // 危険な文字クラスで残ったものはそれぞれ空白 1 個になり、長さはちょうど 4096 文字で切られる。
    const expectedPrefix = 'core detail qwen serve: forged ';
    expect(settle).toEqual({
      blocker: 'authorization_blocked_invalid_state',
      detail: `${expectedPrefix}${'x'.repeat(4096 - expectedPrefix.length)}`,
    });
    // Oracles independent of the implementation: no C0/C1 control may
    // survive either.
    // 実装に依存しない判定: C0/C1 の制御文字も一切残ってはならない。
    // eslint-disable-next-line no-control-regex
    expect(settle?.detail).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    // An oracle independent of the implementation: no code point of the
    // log-line-unsafe class may survive into the detail.
    // 実装に依存しない判定: ログ行として危険な文字クラス（行区切り・ゼロ幅文字・双方向制御・BOM など）の
    // コードポイントは、detail に一つも残ってはならない。
    expect(settle?.detail).not.toMatch(
      /[\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/,
    );
  });
});
