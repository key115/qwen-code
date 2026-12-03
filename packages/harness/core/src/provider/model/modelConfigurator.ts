/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Model, ModelConfig } from './model.js';

// 【補足】このファイルの役割: モデルごとのユーザー設定（推論強度・コンテキストウィンドウ等）を
// 読み書きするインターフェース ModelConfigurator の定義。ModelProvider（modelProvider.ts）が継承し、
// 各プロバイダー（customModelProvider.ts、qoderProvider.ts 等）は provider/impl/modelConfigStore.ts の
// ModelConfigStore に保存を委ねる。provider/impl/modelProviderManager.ts の setModelConfig() が
// assertModelConfigSupported() で検証してから、所有プロバイダーのこのメソッドへ振り分ける。

/**
 * 每模型偏好的读写面：用户为某个模型显式选定的推理参数（effort /
 * thinking / contextWindow 等），键为 Model.key。
 *
 * 持久化语义固定为 user scope settings 的 model.preferences[key]——这是
 * 该类偏好的唯一磁盘落点，读写两侧形状对称：setModelConfig 只覆盖 patch
 * 里显式给出的字段，未写入的字段保留原值，显式 undefined 清除该字段以恢复模型默认；
 * getModelConfig 未配置过返回 undefined，由调用方回落 defaultModelConfig
 * 再回落模型能力默认。与 Model 契约解耦：偏好是易变的用户态，不进目录
 * 对象，也不进 provider 的清单缓存。
 *
 * 日本語（上の中国語コメントの訳）
 * モデルごとのユーザー設定（preferences）を読み書きする窓口。ユーザーが特定モデルに対して明示的に
 * 選んだ推論パラメータ（effort / thinking / contextWindow など）を、Model.key をキーに保持する。
 *
 * 永続化の意味は固定で、ユーザースコープ（user scope）の settings の model.preferences[key] に保存する。
 * これがこの種の設定の唯一のディスク上の保存先で、読み書きの形は対称的である:
 * setModelConfig は patch に明示されたフィールドだけを上書きし、書かれなかったフィールドは元の値を保持、
 * 明示的な undefined はそのフィールドをクリアしてモデル既定に戻す。
 * getModelConfig は未設定なら undefined を返し、呼び出し側は defaultModelConfig、さらにモデル能力の既定へ
 * フォールバックする。Model の契約とは切り離されている: 設定は変わりやすいユーザー状態なので、
 * カタログのオブジェクトにも、プロバイダーのモデル一覧キャッシュにも入れない。
 */
export interface ModelConfigurator {
  /** 读某模型 persist 后的偏好；未配置过返回 undefined。 （あるモデルの保存済み設定を読む。未設定なら undefined） */
  getModelConfig(model: Model): ModelConfig | undefined;

  /**
   * 合并写入某模型的偏好：只覆盖 patch 里显式给出的字段。默认只改本次
   * 会话内存态；persist 为 true 时同步落盘到实现方对应的 settings scope。
   * 写失败不得抛出中断调用方；返回 false 表示未保存。
   *
   * 日本語
   * あるモデルの設定をマージして書き込む。patch に明示されたフィールドだけを上書きする。既定では
   * 今回のセッションのメモリ上の状態だけを変え、persist が true なら実装側の settings スコープへ
   * 同時にディスク保存する。書き込み失敗で例外を投げて呼び出し元を止めてはならず、
   * false を返して「保存されなかった」ことを示す。
   */
  setModelConfig(model: Model, patch: ModelConfig, persist?: boolean): boolean;
}
