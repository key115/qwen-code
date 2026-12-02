/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン起動時などにワークスペースの `serve.channels` 設定から
// チャネルを復元（restore）しようとして失敗した記録を、メモリ上に保持する小さなストア。
// 失敗したチャネルはコミット済みの選択に入らないため、記録しておかないと管理画面では単に
// 「停止中」に見えてしまう。それを防ぎ、失敗理由を HTTP で見せるためのもの。
// 生成: ./run-qwen-serve.ts の createChannelRestoreFailures({ isStale })（コミット済みになった、または
// ワークスペースが消えた記録を stale とみなす）。参照: ./channel-management-service.ts など。
// メッセージは秘密情報をマスクし長さを制限してから保存する。

import { redactLogCredentials } from '@qwen-code/acp-bridge/logRedaction';
import { sanitizeLogText } from '@qwen-code/channel-base';
import { normalizeWorkerDiagnostic } from './channel-worker-diagnostics.js';

/**
 * A channel a workspace's `serve.channels` asked for that the daemon did not
 * bring up. Nothing else records it: a name that failed to restore never
 * joins the committed selection, so the worker snapshots and the management
 * list would otherwise report it as simply stopped.
 *
 * 日本語
 * ワークスペースの `serve.channels` が要求したのに、デーモンが起動できなかったチャネル。他のどこにも
 * 記録されない: 復元に失敗した名前はコミット済みの選択に加わらないので、記録が無ければワーカーの
 * スナップショットや管理一覧には単に「停止中」と表示されてしまう。
 */
export interface ChannelRestoreFailure {
  readonly workspaceCwd: string;
  readonly channel: string;
  readonly message: string;
}

// 【補足】record() の入力型。現在は保存形と同じだが、別名にして入出力の役割を分けている。
export type ChannelRestoreFailureInput = ChannelRestoreFailure;

export interface CreateChannelRestoreFailuresOptions {
  /**
   * Whether a record no longer stands. Consulted on every read rather than
   * on the events that could retire a record, because those events are not
   * all observable here: a later restore by another workspace can commit the
   * name, and a workspace can be disposed while its own restore is still on
   * the channel-control lane. A predicate over current state answers both
   * without an event to hook, and cannot leave a stale record behind.
   *
   * Reads filter; they never delete. The predicate reads live state that can
   * dip — a workspace is briefly absent from the registry while its runtime
   * is replaced — and deleting on a dip would destroy a failure that is still
   * true, which is the defect this whole surface exists to prevent. Records
   * are bounded by the channels a daemon has tried to restore, so keeping a
   * retired one costs nothing worth that risk.
   *
   * 日本語
   * 記録がもう成り立たないかどうか。記録を無効にし得るイベントではなく、読み取りのたびに問い合わせる。
   * そうしたイベントがすべてここで観測できるわけではないため: 別ワークスペースの後続の復元がその名前を
   * コミットすることもあれば、ワークスペース自身の復元がまだチャネル制御レーン（channel-control lane）に
   * 並んでいる間にワークスペースが破棄されることもある。現在の状態に対する述語（predicate）なら、
   * フックすべきイベント無しに両方に答えられ、古い記録を残すこともない。
   *
   * 読み取りはフィルタするだけで削除はしない。述語が読むライブ状態は一時的に欠けることがある —
   * ランタイムの置き換え中、ワークスペースは一瞬レジストリから消える — その瞬間に削除すると、まだ
   * 正しい失敗記録を消してしまう。それこそがこの仕組み全体で防ぎたい不具合である。記録の数は
   * デーモンが復元を試みたチャネル数で抑えられるので、無効になった記録を残してもそのリスクに
   * 見合うほどのコストは無い。
   */
  readonly isStale?: (failure: ChannelRestoreFailure) => boolean;
}

/**
 * Restore failures the daemon still stands behind, keyed by workspace and
 * channel. In memory only: a restarted daemon restores again and records what
 * that attempt did. A record is dropped when it goes stale (see `isStale`) or
 * when an operator acts on the channel or on the whole selection.
 *
 * 日本語
 * デーモンがまだ「正しい」と認めている復元失敗の一覧。ワークスペースとチャネルをキーにする。
 * メモリ上のみ: デーモンが再起動すれば再度復元を試み、その結果を記録する。記録は stale になったとき
 * （`isStale` 参照）か、運用者がそのチャネルまたは選択全体を操作したときに破棄される。
 *
 * 【補足】record: 失敗を追加（同じキーは上書き）/ get・list: stale を除いて返す /
 * clear: 1 件削除 / clearAll: 全削除。
 */
export interface ChannelRestoreFailures {
  record(failures: readonly ChannelRestoreFailureInput[]): void;
  get(workspaceCwd: string, channel: string): ChannelRestoreFailure | undefined;
  list(): ChannelRestoreFailure[];
  clear(workspaceCwd: string, channel: string): void;
  clearAll(): void;
}

// The recorded text is served over HTTP, and an adapter's own error text can
// carry its tokens: redacted and bounded the way the daemon log renders it.
// 記録したテキストは HTTP で配信され、アダプター自身のエラーテキストにはトークンが含まれ得る:
// デーモンのログ表示と同じように、秘密情報をマスク（redact）し、長さを（512 文字に）制限する。
function restoreFailureMessage(message: string): string {
  return sanitizeLogText(
    redactLogCredentials(normalizeWorkerDiagnostic(message)),
    512,
  );
}

// 【補足】ChannelRestoreFailures の実装を返すファクトリ関数。クラスではなく、クロージャで
// byWorkspace（workspaceCwd → (channel → 記録)）の二重 Map を隠蔽したオブジェクトリテラルを返す。
// isStale 未指定なら常に false（何も stale にならない）。
export function createChannelRestoreFailures(
  options: CreateChannelRestoreFailuresOptions = {},
): ChannelRestoreFailures {
  const byWorkspace = new Map<string, Map<string, ChannelRestoreFailure>>();
  const isStale = options.isStale ?? (() => false);
  return {
    record(failures) {
      for (const failure of failures) {
        let channels = byWorkspace.get(failure.workspaceCwd);
        if (!channels) {
          channels = new Map();
          byWorkspace.set(failure.workspaceCwd, channels);
        }
        channels.set(failure.channel, {
          workspaceCwd: failure.workspaceCwd,
          channel: failure.channel,
          message: restoreFailureMessage(failure.message),
        });
      }
    },
    get(workspaceCwd, channel) {
      const failure = byWorkspace.get(workspaceCwd)?.get(channel);
      return failure && !isStale(failure) ? failure : undefined;
    },
    list() {
      return [...byWorkspace.values()]
        .flatMap((channels) => [...channels.values()])
        .filter((failure) => !isStale(failure));
    },
    clear(workspaceCwd, channel) {
      const channels = byWorkspace.get(workspaceCwd);
      if (!channels) return;
      channels.delete(channel);
      if (channels.size === 0) byWorkspace.delete(workspaceCwd);
    },
    clearAll() {
      byWorkspace.clear();
    },
  };
}
