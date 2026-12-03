/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话级状态容器。
 *
 * 单进程多会话改造中，所有「per-session 生命周期」的对象都逐步迁移到这里，并在
 * {@link createSessionState} / `SessionState` 的初始化过程中按依赖顺序完成创建。
 * 一个 Config 对应一个 SessionState，在 Config 构造过程中创建、随会话结束释放。
 * ResourceService 存放共享资源；本类预留会话状态，不改变当前 Config 的归属。
 *
 * 目前为空壳：只提供清晰的创建入口与成员挂载点。迁移按业务域逐个进行——每迁一个
 * 会话级对象，就在 SessionStateInit 增加其入参、在构造函数里完成其初始化，并从
 * Config 移除对应成员。
 *
 * 日本語
 * セッション単位の状態コンテナ。
 *
 * 「1 プロセスで複数セッションを扱う」ための改修の途中で、セッションごとのライフサイクルを持つ
 * オブジェクトを少しずつここへ移していく。それらは {@link createSessionState} / `SessionState`
 * の初期化処理の中で、依存関係の順に生成される。
 * 1 つの Config に 1 つの SessionState が対応し、Config の構築中に作られ、セッション終了とともに解放される。
 * ResourceService は共有リソースを保持し、本クラスはセッション状態の置き場として予約されている
 * （現時点では Config 側の所有関係は変えない）。
 *
 * 現在は空のシェル（殻）で、分かりやすい生成入口とメンバーの取り付け先だけを提供する。
 * 移行は業務ドメインごとに順番に行う。セッション単位のオブジェクトを 1 つ移すたびに、
 * SessionStateInit にその引数を足し、コンストラクタで初期化し、Config から対応メンバーを削除する。
 *
 * 【補足】このファイルの役割: 上記のとおり、セッション単位の状態をまとめるための入れ物。
 * 呼び出し元は packages/harness/core/src/config/config.ts の Config コンストラクタ
 * （`this.sessionState = createSessionState({ sessionId: this._sessionId })`）。
 * 現時点では sessionId しか持たないが、将来 Config に散らばったセッション固有の状態を
 * ここへ集約し、1 プロセス内で複数セッションを安全に共存させることが狙い。
 */

/** SessionState 的初始化入参。迁移进来的会话级对象在此声明其创建所需依赖。 （SessionState の初期化引数。移行してきたセッション単位オブジェクトは、生成に必要な依存をここに宣言する） */
export interface SessionStateInit {
  /** 所属会话 ID。 （所属するセッション ID） */
  sessionId: string;
}

/**
 * 会话级状态。一个会话一个实例，在 Config 构造过程中通过 {@link createSessionState}
 * 创建。构造私有，强制走工厂入口，保证创建路径唯一、清晰。
 *
 * 日本語
 * セッション単位の状態。1 セッションにつき 1 インスタンスで、Config の構築中に
 * {@link createSessionState} を通じて生成される。コンストラクタを private にして
 * ファクトリ経由の生成を強制し、生成経路を 1 本に保つ（Java の static factory パターンと同じ発想）。
 */
export class SessionState {
  /** 所属会话 ID。 （所属するセッション ID。readonly は Java の final フィールドに相当） */
  readonly sessionId: string;

  private constructor(init: SessionStateInit) {
    this.sessionId = init.sessionId;
    // 会话级对象在此按依赖顺序初始化；当前为空壳，迁移时逐个补齐。
    // （セッション単位のオブジェクトはここで依存順に初期化する。現在は空で、移行のたびに追加していく）
  }

  /** 唯一创建入口。 （唯一の生成入口） */
  static create(init: SessionStateInit): SessionState {
    return new SessionState(init);
  }
}

/** 会话级创建入口：Config 构造过程中调用。 （セッション単位の生成入口。Config の構築中に呼ばれる） */
export function createSessionState(init: SessionStateInit): SessionState {
  return SessionState.create(init);
}
