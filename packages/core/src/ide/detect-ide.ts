/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI がどの IDE（の統合ターミナル）上で動いているかを判定する。
// - detectIde() は packages/core/src/ide/ide-client.ts の IdeClient.getInstance() から呼ばれ、
//   接続先 IDE の表示名（/ide コマンドやステータス表示に使う）を決める。
// - detectIdeFromEnv() は VS Code コンパニオン拡張側（packages/vscode-ide-companion/src/extension.ts,
//   ide-server.ts）からも使われ、拡張がどの VS Code 派生製品で動いているかを知るのに使う。
// 判定は主に環境変数（各 IDE が統合ターミナルに注入する変数）に基づく。

// 【補足】サポート対象 IDE の識別子と表示名の一覧。`as const` を付けることで各プロパティが
// リテラル型（例: name の型が string ではなく 'vscode'）として固定され、読み取り専用になる
// （Java の enum に近い使い方だが、実体はただのオブジェクト）。
export const IDE_DEFINITIONS = {
  devin: { name: 'devin', displayName: 'Devin' },
  replit: { name: 'replit', displayName: 'Replit' },
  cursor: { name: 'cursor', displayName: 'Cursor' },
  cloudshell: { name: 'cloudshell', displayName: 'Cloud Shell' },
  codespaces: { name: 'codespaces', displayName: 'GitHub Codespaces' },
  firebasestudio: { name: 'firebasestudio', displayName: 'Firebase Studio' },
  trae: { name: 'trae', displayName: 'Trae' },
  vscode: { name: 'vscode', displayName: 'VS Code' },
  vscodefork: { name: 'vscodefork', displayName: 'IDE' },
} as const;

export interface IdeInfo {
  name: string;
  displayName: string;
}

// 【補足】Google Cloud Shell（エディタ含む）上かどうかを環境変数で判定する。
// `!!` は値を boolean に変換する JavaScript の慣用句（undefined/空文字 → false）。
export function isCloudShell(): boolean {
  return !!(process.env['EDITOR_IN_CLOUD_SHELL'] || process.env['CLOUD_SHELL']);
}

// 【補足】環境変数だけを見て IDE を推定する。上から順に評価し、最初に一致したものを返す。
// VS Code 派生の製品（Cursor 等）も TERM_PROGRAM=vscode を設定するため、より固有の変数を先に調べ、
// どれにも一致しなければ素の VS Code とみなす。
export function detectIdeFromEnv(): IdeInfo {
  if (process.env['__COG_BASHRC_SOURCED']) {
    return IDE_DEFINITIONS.devin;
  }
  if (process.env['REPLIT_USER']) {
    return IDE_DEFINITIONS.replit;
  }
  if (process.env['CURSOR_TRACE_ID']) {
    return IDE_DEFINITIONS.cursor;
  }
  if (process.env['CODESPACES']) {
    return IDE_DEFINITIONS.codespaces;
  }
  if (isCloudShell()) {
    return IDE_DEFINITIONS.cloudshell;
  }
  if (process.env['TERM_PRODUCT'] === 'Trae') {
    return IDE_DEFINITIONS.trae;
  }
  if (process.env['MONOSPACE_ENV']) {
    return IDE_DEFINITIONS.firebasestudio;
  }
  return IDE_DEFINITIONS.vscode;
}

// 【補足】環境変数で「VS Code」と判定された場合に、IDE プロセスのコマンド名に 'code' が
// 含まれるかで本物の VS Code かを再確認する。含まれなければ未知の VS Code フォーク（汎用名 'IDE'）とする。
// ideProcessInfo は process-utils.ts の getIdeProcessInfo() で取得した親 IDE プロセスの情報。
function verifyVSCode(
  ide: IdeInfo,
  ideProcessInfo: {
    pid: number;
    command: string;
  },
): IdeInfo {
  if (ide.name !== IDE_DEFINITIONS.vscode.name) {
    return ide;
  }
  if (
    ideProcessInfo.command &&
    ideProcessInfo.command.toLowerCase().includes('code')
  ) {
    return IDE_DEFINITIONS.vscode;
  }
  return IDE_DEFINITIONS.vscodefork;
}

// 【補足】最終的な IDE 判定。
// 1. ideInfoFromFile（IDE 拡張が書き出した接続情報ファイル内の ideInfo）に name と displayName の両方があれば
//    それを最優先で使う。
// 2. なければ TERM_PROGRAM が 'vscode' でない場合は未対応として undefined を返す。
// 3. 環境変数から推定し、VS Code ならプロセス名で検証する。
// 引数の `ideInfoFromFile?:` の `?` は省略可能な引数（Java のオーバーロード不要で undefined 可）。
export function detectIde(
  ideProcessInfo: {
    pid: number;
    command: string;
  },
  ideInfoFromFile?: { name?: string; displayName?: string },
): IdeInfo | undefined {
  if (ideInfoFromFile?.name && ideInfoFromFile.displayName) {
    return {
      name: ideInfoFromFile.name,
      displayName: ideInfoFromFile.displayName,
    };
  }

  // Only VSCode-based integrations are currently supported.
  // 現在サポートしているのは VS Code ベースの統合のみ。
  if (process.env['TERM_PROGRAM'] !== 'vscode') {
    return undefined;
  }

  const ide = detectIdeFromEnv();
  return verifyVSCode(ide, ideProcessInfo);
}
