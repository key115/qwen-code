/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 外部エディタ設定ダイアログに表示する「選択可能なエディタ一覧」を作る。
// 各エディタがインストール済みか（checkHasEditorType）とサンドボックス内で使えるか
// （allowEditorTypeInSandbox）を core の utils/editor.ts で判定し、表示名と無効化フラグを付ける。
// 主な呼び出し元: ui/components/EditorSettingsDialog.tsx、ui/opentui/dialogs-misc.tsx。
// モジュール末尾でシングルトン（editorSettingsManager）を export し、判定結果をプロセス内でキャッシュする。

import {
  allowEditorTypeInSandbox,
  checkHasEditorType,
} from '@qwen-code/qwen-code-core/utils/editor.js';
import type { EditorType } from '@qwen-code/qwen-code-core/utils/editor.js';

// 【補足】ダイアログ 1 行分の表示情報。type は EditorType（文字列リテラルのユニオン型）に
// 「未設定」を表す 'not_set' を加えたもの。disabled=true の行は選択不可として描画される。
export interface EditorDisplay {
  name: string;
  type: EditorType | 'not_set';
  disabled: boolean;
}

// 【補足】Record<EditorType, string> は Java の Map<EditorType, String> に近いが、
// EditorType の全メンバーをキーとして必須にするため、エディタ種別を追加して
// ここを書き忘れるとコンパイルエラーになる（網羅性チェックの役割）。
export const EDITOR_DISPLAY_NAMES: Record<EditorType, string> = {
  cursor: 'Cursor',
  emacs: 'Emacs',
  neovim: 'Neovim',
  vim: 'Vim',
  vscode: 'VS Code',
  vscodium: 'VSCodium',
  windsurf: 'Windsurf',
  zed: 'Zed',
  trae: 'Trae',
};

class EditorSettingsManager {
  private availableEditors: EditorDisplay[] | undefined;

  // Probing spawns a shell per editor, so it waits until a dialog asks.
  // 存在確認（probing）はエディタごとにシェルを起動するため、ダイアログから要求されるまで遅延させる。
  // 【補足】`??=` は「左辺が null/undefined のときだけ代入」する演算子。初回呼び出し時に一度だけ
  // 一覧を作り、以降は availableEditors のキャッシュを返す（遅延初期化）。
  // ラベルは「未インストール」が「サンドボックスでは使用不可」より優先される（後から上書きするため）。
  getAvailableEditorDisplays(): EditorDisplay[] {
    const editorTypes = Object.keys(
      EDITOR_DISPLAY_NAMES,
    ).sort() as EditorType[];
    this.availableEditors ??= [
      {
        name: 'None',
        type: 'not_set',
        disabled: false,
      },
      ...editorTypes.map((type) => {
        const hasEditor = checkHasEditorType(type);
        const isAllowedInSandbox = allowEditorTypeInSandbox(type);

        let labelSuffix = !isAllowedInSandbox
          ? ' (Not available in sandbox)'
          : '';
        labelSuffix = !hasEditor ? ' (Not installed)' : labelSuffix;

        return {
          name: EDITOR_DISPLAY_NAMES[type] + labelSuffix,
          type,
          disabled: !hasEditor || !isAllowedInSandbox,
        };
      }),
    ];
    return this.availableEditors;
  }
}

export const editorSettingsManager = new EditorSettingsManager();
