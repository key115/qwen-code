/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル（Slack/GitHub 等）へのメッセージ配信（delivery）を、事前に許可された
// ものだけに限定するための「認可ストア」（authorization store）。エージェントのセッションが勝手に任意の
// 宛先へ送信できないよう、デーモンが発行した許可と配信要求を突き合わせる。
// 許可の発行元は 2 種類:
//  - prompt: チャネル経由で届いたプロンプトへの返信。./routes/session-prompt-admission.ts が
//    authorizePrompt() で登録し、失敗時は revokePrompt() で取り消す。1 回使うと消える（ワンショット）。
//  - scheduled: スケジュールタスク（定期／一回限り）の配信。./server.ts が registerScheduledTask() で登録。
// 実際の照合は ./run-qwen-serve.ts の createBoundChannelDeliveryHandler() が consume() を呼んで行う。
// キーは [workspaceCwd, sessionId, id] の JSON 文字列で、ワークスペースとセッションをまたいだ流用を防ぐ。

// 【補足】配信先。channelName（設定上のチャネル名）と、ユーザー宛て（'user'）かチャット宛て（'chat'）か、
// そしてその ID。`'user' | 'chat'` は文字列リテラルのユニオン型（Java の enum に近い）。
export interface ChannelDeliveryAuthorizationTarget {
  channelName: string;
  type: 'user' | 'chat';
  id: string;
}

interface PromptAuthorization {
  sessionId: string;
  deliveryId: string;
  target: ChannelDeliveryAuthorizationTarget;
}

// 【補足】スケジュールタスクの許可。recurring（定期実行）なら使っても消さず、lastConsumedAt（最後に
// 消費した発火時刻）を更新してリプレイ（同じ発火の再送）を防ぐ。
interface ScheduledTaskAuthorization {
  sessionId: string;
  taskId: string;
  target: ChannelDeliveryAuthorizationTarget;
  recurring: boolean;
  lastConsumedAt: number;
}

// 【補足】consume() に渡される配信要求。source により必須の項目が異なる:
// prompt なら promptId === deliveryId、scheduled なら deliveryId === `${taskId}:${firedAt}` でなければならない。
interface DeliveryAuthorizationRequest {
  sessionId: string;
  deliveryId: string;
  source: 'prompt' | 'scheduled';
  target: ChannelDeliveryAuthorizationTarget;
  promptId?: string;
  taskId?: string;
  firedAt?: number;
}

// 【補足】Map のキー。JSON.stringify で配列を文字列化することで、区切り文字の衝突（例: パスに ':' を含む）を避ける。
function authorizationKey(
  workspaceCwd: string,
  sessionId: string,
  id: string,
): string {
  return JSON.stringify([workspaceCwd, sessionId, id]);
}

function targetsEqual(
  left: ChannelDeliveryAuthorizationTarget,
  right: ChannelDeliveryAuthorizationTarget,
): boolean {
  return (
    left.channelName === right.channelName &&
    left.type === right.type &&
    left.id === right.id
  );
}

// 【補足】`#prompts` のような `#` 付きフィールドは JavaScript のネイティブ private フィールド（実行時にも
// 外部から参照不可）。TypeScript の `private` キーワードはコンパイル時だけの制約である点が異なる。
// 状態はすべてメモリ上で、デーモンを再起動すると消える。
export class ChannelDeliveryAuthorizationStore {
  readonly #prompts = new Map<string, ChannelDeliveryAuthorizationTarget>();
  readonly #scheduledTasks = new Map<string, ScheduledTaskAuthorization>();

  authorizePrompt(
    workspaceCwd: string,
    authorization: PromptAuthorization,
  ): void {
    this.#prompts.set(
      authorizationKey(
        workspaceCwd,
        authorization.sessionId,
        authorization.deliveryId,
      ),
      authorization.target,
    );
  }

  revokePrompt(
    workspaceCwd: string,
    sessionId: string,
    deliveryId: string,
  ): void {
    this.#prompts.delete(authorizationKey(workspaceCwd, sessionId, deliveryId));
  }

  // 【補足】スケジュールタスクの許可を登録（または更新）する。既存の lastConsumedAt を引き継ぐので、
  // 再登録しても既に配信済みの発火が再び許可されることはない。初回は lastFiredAt（無ければ 0）から始める。
  // `Omit<T, 'k'> & {...}` は「T から k を除き、別の項目を足した型」を作る TypeScript のユーティリティ型の組み合わせ。
  registerScheduledTask(
    workspaceCwd: string,
    authorization: Omit<ScheduledTaskAuthorization, 'lastConsumedAt'> & {
      lastFiredAt?: number;
    },
  ): void {
    const key = authorizationKey(
      workspaceCwd,
      authorization.sessionId,
      authorization.taskId,
    );
    const current = this.#scheduledTasks.get(key);
    this.#scheduledTasks.set(key, {
      sessionId: authorization.sessionId,
      taskId: authorization.taskId,
      target: authorization.target,
      recurring: authorization.recurring,
      lastConsumedAt: current?.lastConsumedAt ?? authorization.lastFiredAt ?? 0,
    });
  }

  revokeScheduledTask(
    workspaceCwd: string,
    sessionId: string,
    taskId: string,
  ): void {
    this.#scheduledTasks.delete(
      authorizationKey(workspaceCwd, sessionId, taskId),
    );
  }

  // 【補足】配信要求が許可されているか判定し、許可されていれば消費（consume）して true を返す。
  //  - prompt: ID の整合性を確認 → 登録済みの宛先と一致すれば許可を削除して true（1 回限り）。
  //  - scheduled: deliveryId の形式を確認 → 登録があり、発火時刻が前回消費より新しく、宛先が一致すれば true。
  //    定期タスクは lastConsumedAt を更新、一回限りのタスクは許可を削除する。
  // いずれかに失敗すれば false（呼び出し側は 'channel_delivery_invalid' として拒否する）。
  consume(
    workspaceCwd: string,
    request: DeliveryAuthorizationRequest,
  ): boolean {
    if (request.source === 'prompt') {
      if (request.promptId !== request.deliveryId) return false;
      const key = authorizationKey(
        workspaceCwd,
        request.sessionId,
        request.deliveryId,
      );
      const target = this.#prompts.get(key);
      if (!target || !targetsEqual(target, request.target)) return false;
      this.#prompts.delete(key);
      return true;
    }

    if (
      typeof request.taskId !== 'string' ||
      typeof request.firedAt !== 'number' ||
      request.deliveryId !== `${request.taskId}:${request.firedAt}`
    ) {
      return false;
    }
    const key = authorizationKey(
      workspaceCwd,
      request.sessionId,
      request.taskId,
    );
    const authorization = this.#scheduledTasks.get(key);
    if (
      !authorization ||
      request.firedAt <= authorization.lastConsumedAt ||
      !targetsEqual(authorization.target, request.target)
    ) {
      return false;
    }
    if (authorization.recurring) {
      authorization.lastConsumedAt = request.firedAt;
    } else {
      this.#scheduledTasks.delete(key);
    }
    return true;
  }
}
