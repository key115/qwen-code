/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  FileHistoryService,
  deserializeSnapshots,
  serializeSnapshot,
  type SerializedFileHistorySnapshot,
  type RetainedFileHistoryStorage,
} from '../services/fileHistoryService.js';

// 【補足】このファイルの役割: Managed Runtime（サーバー側でホストされるワークスペース）向けに、
// ファイル履歴サービス（../services/fileHistoryService.ts の FileHistoryService）を包むクラス。
// ツールがファイルを書き換える前のバックアップ（スナップショット）をプロンプト単位で記録し、
// その状態を外部へシリアライズ可能な形（ManagedToolFileHistoryState）で取り出せるようにする。
// 主な利用元: packages/cli/src/serve/managed-runtime-file-history.ts の ManagedRuntimeFileHistory
// （外部改変検出や巻き戻しを追加で担う）。シリアライズ形式は ./managed-tool-file-history-protocol.ts が検証する。
// 主な特徴:
//   - 全操作を run() で直列化（前の操作が終わるまで次を始めない Promise チェーン）。
//   - スナップショットが変化するたびに revision を 1 増やし、外部が変更の有無を検知できるようにする。
//   - 一度 checkpoint したプロンプト（ターン）を後から再オープンすることを禁止する。

// 【補足】外部に渡す状態。ownerSessionId は履歴の持ち主セッション、revision は変更カウンタ、
// snapshots はシリアライズ済みスナップショット列。
export interface ManagedToolFileHistoryState {
  ownerSessionId: string;
  revision: number;
  snapshots: SerializedFileHistorySnapshot[];
}

// 【補足】スナップショット配列を、既知のフィールドだけを持つ新しいオブジェクトに深くコピーする
// （余計なフィールドを落とし、呼び出し元と内部状態が参照を共有しないようにする）。
// バックアップの version が 0 以上の安全な整数でなければ例外を投げる（不正な外部入力の拒否）。
// failed フラグは true のときだけ付ける。
function copySnapshots(
  snapshots: SerializedFileHistorySnapshot[],
): SerializedFileHistorySnapshot[] {
  return snapshots.map((snapshot) => ({
    promptId: snapshot.promptId,
    timestamp: snapshot.timestamp,
    trackedFileBackups: Object.fromEntries(
      Object.entries(snapshot.trackedFileBackups).map(([filePath, backup]) => {
        if (!Number.isSafeInteger(backup.version) || backup.version < 0) {
          throw new Error('Invalid managed file history backup version.');
        }
        return [
          filePath,
          {
            backupFileName: backup.backupFileName,
            version: backup.version,
            backupTime: backup.backupTime,
            ...(backup.failed ? { failed: true } : {}),
          },
        ];
      }),
    ),
  }));
}

// 【補足】フィールドの意味:
//   - service: 実際のバックアップ処理を行う FileHistoryService。
//   - initialization: 復元したスナップショットの検証（validateRestoredSnapshots）の完了を表す Promise。
//   - pending: 直列化のための「最後にキューに入った操作」の Promise（成否にかかわらず resolve する）。
//   - startedPrompts: 既にスナップショットを作ったプロンプト ID の集合（再オープン禁止の判定用）。
//   - revision / snapshots / snapshotJson: 最後に取り込んだ状態とその JSON 文字列（変化検出用）。
export class ManagedToolFileHistory {
  readonly service: FileHistoryService;
  private readonly initialization: Promise<void>;
  private pending: Promise<void> = Promise.resolve();
  private readonly startedPrompts: Set<string>;
  private revision = 0;
  private snapshots: SerializedFileHistorySnapshot[];
  private snapshotJson: string;

  // 【補足】FileHistoryService を有効状態（第 2 引数 true）で作り、スナップショット更新時の
  // コールバックに capture() を渡す。渡されたシリアライズ済みスナップショットを検証付きコピーしてから
  // 復元し、非同期の整合性検証を開始する。
  constructor(
    private readonly ownerSessionId: string,
    cwd: string,
    serializedSnapshots: SerializedFileHistorySnapshot[],
    retainedStorage?: RetainedFileHistoryStorage,
  ) {
    this.service = new FileHistoryService(
      ownerSessionId,
      true,
      cwd,
      () => this.capture(),
      retainedStorage,
    );
    this.service.restoreFromSnapshots(
      deserializeSnapshots(copySnapshots(serializedSnapshots)),
    );
    this.snapshots = this.readSnapshots();
    this.snapshotJson = JSON.stringify(this.snapshots);
    this.startedPrompts = new Set(
      this.snapshots.map(({ promptId }) => promptId),
    );
    this.initialization = this.service.validateRestoredSnapshots();
    // 【補足】ここで catch を付けておかないと、誰も ready() を await しないうちに検証が失敗した場合に
    // 「未処理の Promise 拒否（unhandled rejection）」になる。エラー自体は ready()/run() の await で表面化する。
    void this.initialization.catch(() => {});
  }

  // 【補足】復元スナップショットの検証完了を待つための Promise を返す（失敗時は reject）。
  ready(): Promise<void> {
    return this.initialization;
  }

  // 【補足】現在の状態を返す。structuredClone で深いコピーを返すので、呼び出し側が変更しても内部に影響しない。
  state(): ManagedToolFileHistoryState {
    return {
      ownerSessionId: this.ownerSessionId,
      revision: this.revision,
      snapshots: structuredClone(this.snapshots),
    };
  }

  // 【補足】プロンプト（ターン）開始時のチェックポイント。直前のスナップショットが同じ promptId なら
  // 何もしない（冪等）。過去に開始済みの別ターンを再び開こうとしたら例外。それ以外は新しい
  // スナップショットを作成して開始済みとして記録する。`.at(-1)` は配列の末尾要素を取る書き方。
  checkpoint(promptId: string): Promise<void> {
    return this.run(async () => {
      if (this.service.getSnapshots().at(-1)?.promptId === promptId) return;
      if (this.startedPrompts.has(promptId)) {
        throw new Error('Managed file history cannot reopen an earlier turn.');
      }
      await this.service.makeSnapshot(promptId);
      this.startedPrompts.add(promptId);
    });
  }

  // 【補足】操作を直列に実行するためのキュー（Promise チェーンによる簡易ミューテックス）。
  //   1. 前の操作（pending）の完了を待ち、さらに初期検証（initialization）の完了を待つ。
  //   2. operation を実行し、成否にかかわらず finally で capture() して状態変化を取り込む。
  //   3. pending を「result の成否を無視して resolve する Promise」に差し替える。こうしないと
  //      1 つの失敗で以降のキュー全体が reject され続けてしまう。
  // 呼び出し側には operation の結果（または例外）がそのまま返る。
  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(async () => {
      await this.initialization;
      try {
        return await operation();
      } finally {
        this.capture();
      }
    });
    this.pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  // 【補足】呼び出し時点までにキューに入った操作がすべて終わるまで待つ（初期検証の失敗は例外として伝わる）。
  async drain(): Promise<void> {
    const pending = this.pending;
    await this.initialization;
    await pending;
  }

  private readSnapshots(): SerializedFileHistorySnapshot[] {
    return copySnapshots(this.service.getSnapshots().map(serializeSnapshot));
  }

  // 【補足】サービスの現在のスナップショットを読み、前回取り込んだ JSON と異なるときだけ
  // 状態を更新して revision を進める（JSON 文字列比較による安価な変化検出）。
  private capture(): void {
    const snapshots = this.readSnapshots();
    const snapshotJson = JSON.stringify(snapshots);
    if (snapshotJson === this.snapshotJson) return;
    this.snapshots = snapshots;
    this.snapshotJson = snapshotJson;
    this.revision++;
  }
}
