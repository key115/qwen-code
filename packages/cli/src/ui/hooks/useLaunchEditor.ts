// 【補足】このファイルの役割: 指定ファイルを外部エディタ（vim、VS Code、notepad など）で開き、
// ユーザーが編集を終えて閉じるまで待つ関数 launchEditor を返すフック。
// エディタ起動中は Ink の raw モードを解除し、プログラム状態（utils/program-status.ts が端末へ送る OSC 7501 の状態通知）を取り下げて
// 端末をエディタに明け渡し、終了後に元へ戻す。spawnSync（同期実行）なので、エディタ終了まで Node のイベントループは止まる。
// 主な呼び出し元: ui/components/messages/ToolConfirmationMessage.tsx（ツール実行前の内容編集）、
// ui/components/SkillReviewDialog.tsx、ui/components/MemoryDialog.tsx、ui/components/subagents/ 配下のサブエージェント作成・編集画面。
import { useCallback } from 'react';
import { useStdin } from 'ink';
import type { EditorType } from '@qwen-code/qwen-code-core/utils/editor.js';
import { getEditorExecutable } from '@qwen-code/qwen-code-core/utils/editor.js';
import { spawnSync } from 'child_process';
import { useSettings } from '../contexts/SettingsContext.js';
import {
  releaseProgramStatus,
  restoreProgramStatus,
} from '../../utils/program-status.js';

/**
 * Determines the editor command to use based on user preferences and platform.
 *
 * 日本語
 * ユーザー設定とプラットフォームに基づいて、使用するエディタコマンドを決める。
 * 【補足】設定（general.preferredEditor）があればその実行ファイルを使い、見つからなければ例外を投げる。
 * 設定がなければ OS ごとの既定値（macOS は TextEdit、Windows は notepad、それ以外は $VISUAL → $EDITOR → vi）。
 */
function getEditorCommand(preferredEditor?: EditorType): string {
  if (preferredEditor) {
    const execCmd = getEditorExecutable(preferredEditor);
    if (!execCmd) {
      throw new Error(
        `No available editor found for ${preferredEditor}. ` +
          `Please install a supported editor or set a different preferredEditor in settings.`,
      );
    }
    return execCmd;
  }

  // Platform-specific defaults with UI preference for macOS
  // プラットフォームごとの既定値（macOS では GUI エディタを優先）。
  switch (process.platform) {
    case 'darwin':
      return 'open -t'; // TextEdit in plain text mode （プレーンテキストモードの TextEdit）
    case 'win32':
      return 'notepad';
    default:
      return process.env['VISUAL'] || process.env['EDITOR'] || 'vi';
  }
}

/**
 * React hook that provides an editor launcher function.
 * Uses settings context and stdin management internally.
 *
 * 日本語
 * エディタを起動する関数を提供する React フック。
 * 内部で設定コンテキストと stdin の管理を利用する。
 */
export function useLaunchEditor() {
  const settings = useSettings();
  const { stdin, setRawMode } = useStdin();

  const launchEditor = useCallback(
    async (filePath: string): Promise<void> => {
      const preferredEditor = settings.merged.general?.preferredEditor as
        | EditorType
        | undefined;
      const editor = getEditorCommand(preferredEditor);

      // Handle different editor command formats
      // エディタコマンドの形式の違いを扱う。
      let editorCommand: string;
      let editorArgs: string[];

      if (editor === 'open -t') {
        // macOS TextEdit in plain text mode
        // macOS のプレーンテキストモードの TextEdit。
        editorCommand = 'open';
        editorArgs = ['-t', filePath];
      } else {
        // Standard editor command
        // 通常のエディタコマンド。
        // 【補足】$EDITOR に "code --wait" のような引数付きの値が入っていると、ここでは分割されず
        // 1 つのコマンド名として扱われる点に注意【推測】（Windows の .cmd/.bat 以外は shell を使わないため）。
        editorCommand = editor;
        editorArgs = [filePath];
      }

      // Temporarily disable raw mode for editor
      // エディタのために一時的に raw モードを無効にする。
      // 【補足】raw モードは 1 文字ずつ入力を受け取る端末モード。Ink が有効にしているので、
      // そのままだとエディタが正しく入力を受け取れない。
      const wasRaw = stdin?.isRaw ?? false;
      try {
        setRawMode?.(false);
        releaseProgramStatus();

        // On Windows, .cmd and .bat files need shell: true
        // Windows では .cmd や .bat ファイルの実行に shell: true が必要。
        const needsShell =
          process.platform === 'win32' &&
          (editorCommand.endsWith('.cmd') || editorCommand.endsWith('.bat'));

        const { status, error } = spawnSync(editorCommand, editorArgs, {
          stdio: 'inherit',
          shell: needsShell,
        });

        if (error) throw error;
        if (typeof status === 'number' && status !== 0) {
          throw new Error(`Editor exited with status ${status}`);
        }
      } finally {
        // Before the raw-mode restore, which can throw.
        // raw モードの復元は例外を投げ得るので、その前に実行する。
        restoreProgramStatus();
        if (wasRaw) setRawMode?.(true);
      }
    },
    [settings.merged.general?.preferredEditor, setRawMode, stdin],
  );

  return launchEditor;
}
