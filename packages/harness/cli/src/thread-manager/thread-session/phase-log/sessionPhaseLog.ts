/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话生命周期阶段耗时日志：包裹 open 与首轮的每个阶段，在 init 帧与首 token
 * 两个边界输出汇总，用于回答「慢在哪一段」。
 * 仅写 run 日志，不进协议帧，也不改变执行顺序与错误语义。
 *
 * 日本語
 * セッションのライフサイクル各フェーズの所要時間ログ: open（セッション開始）と最初のターンの各フェーズを包み、
 * init フレームと最初のトークンという 2 つの境界で集計を出力する。「どの区間で遅いのか」に答えるためのもの。
 * run ログにだけ書き、プロトコルフレームには含めない。実行順序やエラーの意味も変えない。
 */

// 【補足】このファイルの役割:
// - 生成元: thread-manager/threadManager.ts（セッション受付時）、headless/headlessSession.ts、
//   thread-session/threadSession.ts のコンストラクタ（未指定時に new SessionPhaseLog(sessionId)）。
// - 使用例: threadSession.ts の start() で `this.phaseLog.phaseSync('会话广播与桥接装配', ...)` のように各段を包む。
//   turn/inferenceReadiness.ts でも使われる。
// - フェーズ名やログのキー（自受理起ms、耗时ms など）は中国語のままで、外部の解析ツールがこれで切り分けるため変更不可。

import { runLogger } from '@qwen-code/core';

export interface SessionPhaseRecord {
  /** 阶段名，中文且稳定：外部可能拿它做日志切分，不要随意改词。 （フェーズ名。中国語で固定: 外部がこれでログを切り分ける可能性があるので、むやみに言い回しを変えないこと） */
  readonly name: string;
  /** 这一步做了什么，一句话。 （このステップで何をしたかを一言で） */
  readonly work: string;
  readonly durationMs: number;
  readonly status?: 'resolved' | 'rejected';
}

// 【補足】1 セッション分のフェーズ記録を溜めるクラス。receivedAt はインスタンス生成時刻（= セッション受付時刻）で、
// 各ログの「自受理起ms（受付からの経過ミリ秒）」の基準になる。
export class SessionPhaseLog {
  private readonly records: SessionPhaseRecord[] = [];
  private readonly receivedAt = Date.now();

  // 【補足】コンストラクタ引数に `private readonly` を付けると、同名のフィールド宣言と代入を自動で行う
  // （TS のパラメータプロパティ。Java のように this.sessionId = sessionId を書く必要がない）。
  constructor(private readonly sessionId: string) {}

  /**
   * 包裹一段异步工作：记耗时、立即打一行、原样返回或抛出。
   *
   * 阶段名用中文是接入方要求的（他们的排查面板按中文阶段名切分）；`work` 写这一步
   * **做了什么**而不是怎么做，因为日志的读者要的是「这 3 秒花在哪件事上」。
   *
   * 日本語
   * 非同期の処理を 1 区間包む: 所要時間を記録し、すぐに 1 行ログを出し、結果はそのまま返すか例外をそのまま投げる。
   *
   * フェーズ名を中国語にしているのは連携先の要望（彼らの調査用ダッシュボードが中国語のフェーズ名で切り分ける）。
   * `work` にはそのステップを「どうやったか」ではなく**何をしたか**を書く。ログの読み手が知りたいのは
   * 「この 3 秒は何に使われたのか」だから。
   * 【補足】status の初期値を 'rejected' にしておき、run() が正常終了したときだけ 'resolved' に変える。
   * finally は成功・例外のどちらでも走るので、例外時は 'rejected' のまま記録される。
   */
  async phase<T>(
    name: string,
    work: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    this.start(name, work);
    let status: 'resolved' | 'rejected' = 'rejected';
    try {
      const result = await run();
      status = 'resolved';
      return result;
    } finally {
      this.record(name, work, Date.now() - startedAt, status);
    }
  }

  /** 同步版本：装配期大量步骤是同步的（读设置、建注册表），不该为了计时改成异步。 （同期版: 組み立て期のステップの多くは同期処理（設定の読み込み、レジストリの構築）なので、計測のためだけに非同期化すべきではない） */
  phaseSync<T>(name: string, work: string, run: () => T): T {
    const startedAt = Date.now();
    this.start(name, work);
    let status: 'resolved' | 'rejected' = 'rejected';
    try {
      const result = run();
      status = 'resolved';
      return result;
    } finally {
      this.record(name, work, Date.now() - startedAt, status);
    }
  }

  /**
   * 记一个**不由本实例包裹**的耗时（例如引擎内部算好的首 token 间隔）。
   *
   * 单独开这个方法而不是让调用方自己 log：汇总表的完整性依赖所有阶段都进
   * `records`，漏一条就会出现「汇总加起来不等于总耗时」却看不出缺了谁。
   *
   * 日本語
   * このインスタンスが**包んでいない**所要時間（例: エンジン内部で計算済みの最初のトークンまでの間隔）を記録する。
   *
   * 呼び出し側に自分でログを出させず専用メソッドを用意するのは、集計表の完全性がすべてのフェーズが `records` に
   * 入っていることに依存しているから。1 件でも漏れると「集計の合計が全体の所要時間と合わない」のに、何が
   * 欠けているのか分からなくなる。
   */
  recordExternal(
    name: string,
    work: string,
    durationMs: number,
    status?: 'resolved' | 'rejected',
  ): void {
    this.record(name, work, durationMs, status);
  }

  /** 汇总表。在 init 帧出门与首 token 到达两个边界各打一次。 （集計表。init フレームの送出時と最初のトークン到着時の 2 つの境界でそれぞれ 1 回出力する） */
  summary(title: string): void {
    this.log(`[会话阶段汇总] ${title}`, {
      sessionId: this.sessionId,
      自受理起ms: Date.now() - this.receivedAt,
      阶段: this.records.map((r) => `${r.name}=${r.durationMs}ms`),
    });
  }

  private log(message: string, fields: Record<string, unknown>): void {
    try {
      runLogger.log(message, fields);
    } catch {
      // 日志失败不能阻止阶段执行或覆盖原始异常。
      // ログの失敗によってフェーズの実行を止めたり、元の例外を上書きしたりしてはならない。
    }
  }

  private start(name: string, work: string): void {
    this.log(`[会话阶段开始] ${name}`, {
      sessionId: this.sessionId,
      工作: work,
      event: 'started',
      自受理起ms: Date.now() - this.receivedAt,
    });
  }

  private record(
    name: string,
    work: string,
    durationMs: number,
    status?: 'resolved' | 'rejected',
  ): void {
    this.records.push({
      name,
      work,
      durationMs,
      ...(status ? { status } : {}),
    });
    this.log(`[会话阶段] ${name}`, {
      sessionId: this.sessionId,
      工作: work,
      耗时ms: durationMs,
      ...(status ? { event: 'finished', status } : {}),
      自受理起ms: Date.now() - this.receivedAt,
    });
  }
}
