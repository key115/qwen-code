// 【補足】このファイルの役割: 複数の取得元（デーモンから得たコマンド、スキル由来のコマンド、
// web-shell ローカルのコマンドなど）のスラッシュコマンド一覧を、名前をキーに 1 つへ統合する。
// 呼び出し元: App.tsx と components/ChatPane.tsx（入力欄の補完に渡すコマンド一覧の構築）。
import type { CommandInfo } from '../adapters/types';

// 【補足】後のグループほど優先して上書きする（オブジェクトのスプレッド `...` で後勝ち）。
// ただし説明・引数ヒント・自動送信・サブコマンドは、後のグループで空/未定義なら前の値を残す。
// 出力順は各コマンド名が最初に現れた順（Map は挿入順を保持する）。
// `||` は空文字も「無し」とみなし、`??` は null/undefined のときだけ前の値を使う点が違う。
export function mergeCommands(...groups: CommandInfo[][]): CommandInfo[] {
  const byName = new Map<string, CommandInfo>();
  for (const group of groups) {
    for (const command of group) {
      const existing = byName.get(command.name);
      if (existing) {
        byName.set(command.name, {
          ...existing,
          ...command,
          description: command.description || existing.description,
          argumentHint: command.argumentHint ?? existing.argumentHint,
          autoSubmit: command.autoSubmit ?? existing.autoSubmit,
          subcommands: command.subcommands ?? existing.subcommands,
        });
      } else {
        byName.set(command.name, command);
      }
    }
  }
  return [...byName.values()];
}
