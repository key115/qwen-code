/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  hasValidEditorCommand,
  type EditorType,
  EDITOR_DISPLAY_NAMES,
} from '@qwen-code/core';

// 【補足】このファイルの役割: 「外部エディタ設定」ダイアログに並べる選択肢の一覧を作る。
// - core の EDITOR_DISPLAY_NAMES（VS Code / Vim など対応エディタの表示名表）を元に、
//   各エディタのコマンドが実際にインストールされているかを hasValidEditorCommand() で判定する。
// - 未インストールのものは「(Not installed)」付き・選択不可（disabled）として表示する。
// - 呼び出し元: packages/harness/cli/src/ui/components/EditorSettingsDialog.tsx が
//   editorSettingsManager.getAvailableEditorDisplays() でリストを取得する。

// 【補足】ダイアログの 1 行分の表示情報。type の 'not_set' は「エディタを使わない（None）」を表す
// 特別な値で、EditorType（文字列リテラルのユニオン型）に追加したユニオン型になっている。
export interface EditorDisplay {
  name: string;
  type: EditorType | 'not_set';
  disabled: boolean;
}

// 【補足】一覧はコンストラクタで 1 回だけ作成してキャッシュする。インストール判定は
// 外部コマンドの存在確認を伴うため、ダイアログを開くたびに再計算しないための設計。
class EditorSettingsManager {
  private readonly availableEditors: EditorDisplay[];

  constructor() {
    // 【補足】Object.keys() は string[] を返すため、`as EditorType[]` で型を絞り込んでいる
    // （Java のキャストに近いが、実行時の検査は行われない型アサーション）。sort() で表示順を安定させる。
    const editorTypes = Object.keys(
      EDITOR_DISPLAY_NAMES,
    ).sort() as EditorType[];
    this.availableEditors = [
      {
        name: 'None',
        type: 'not_set',
        disabled: false,
      },
      ...editorTypes.map((type) => {
        const hasEditor = hasValidEditorCommand(type);
        const labelSuffix = !hasEditor ? ' (Not installed)' : '';

        return {
          name: EDITOR_DISPLAY_NAMES[type] + labelSuffix,
          type,
          disabled: !hasEditor,
        };
      }),
    ];
  }

  getAvailableEditorDisplays(): EditorDisplay[] {
    return this.availableEditors;
  }
}

// 【補足】モジュール読み込み時に 1 つだけ生成されるシングルトン。ESM のモジュールは
// 1 度しか評価されないので、Java の static なシングルトンと同じように共有される。
export const editorSettingsManager = new EditorSettingsManager();
