// 【補足】このファイルの役割: セッション中に「Qwen の調子はどうですか？」と尋ねる簡易フィードバック
// ダイアログ（表示専用、キー入力処理は持たない）と、その選択肢の定数を定義する。
// - 表示: packages/cli/src/ui/components/Composer.tsx が uiState.isFeedbackDialogOpen のとき描画する。
// - キー入力: packages/cli/src/ui/components/InputPrompt.tsx が FEEDBACK_DIALOG_KEYS に含まれるキーを
//   受け取ると uiActions.submitFeedback(Number(key.name)) を呼ぶ。それ以外のキーではダイアログを一時的に閉じる。
// - 評価値の解釈: packages/cli/src/ui/hooks/useFeedbackDialog.ts が FEEDBACK_OPTIONS を参照して処理する。
// 【補足】ファイル冒頭にライセンスヘッダーが無い点は他ファイルと異なるが、元ソースのまま。
import { Box, Text } from 'ink';
import type React from 'react';
import { t } from '../i18n/index.js';
import { ICON } from './constants.js';

// 【補足】評価値の定数。`as const` を付けると各値がリテラル型（1, 2, 3, 0）として固定され、
// readonly になる（Java の static final 定数群に近い）。DISMISS=0 は「回答しない」。
// useFeedbackDialog.ts では GOOD〜FINE（1〜3）の範囲を有効な評価として扱う。
export const FEEDBACK_OPTIONS = {
  GOOD: 1,
  BAD: 2,
  FINE: 3,
  DISMISS: 0,
} as const;

// 【補足】評価値 → 押すべきキー文字のマッピング。`[FEEDBACK_OPTIONS.GOOD]` は計算プロパティ名
// （computed property name）で、定数の値をキーとして使っている。画面表示用。
const FEEDBACK_OPTION_KEYS = {
  [FEEDBACK_OPTIONS.GOOD]: '1',
  [FEEDBACK_OPTIONS.BAD]: '2',
  [FEEDBACK_OPTIONS.FINE]: '3',
  [FEEDBACK_OPTIONS.DISMISS]: '0',
} as const;

// 【補足】ダイアログ表示中に「回答」として受け付けるキー一覧。InputPrompt.tsx のキー処理で使われる。
// キー文字がそのまま Number() で評価値に変換されるため、FEEDBACK_OPTIONS の値と一致させる必要がある。
export const FEEDBACK_DIALOG_KEYS = ['1', '2', '3', '0'] as const;

// 【補足】props を持たない表示専用コンポーネント。React.FC は関数コンポーネントの型。
export const FeedbackDialog: React.FC = () => (
  <Box flexDirection="column" marginY={1}>
    <Box>
      <Text color="cyan">{ICON.CIRCLE_FILLED + ' '}</Text>
      <Text bold>{t('How is Qwen doing this session? (optional)')}</Text>
    </Box>
    <Box marginTop={1}>
      <Text color="cyan">{FEEDBACK_OPTION_KEYS[FEEDBACK_OPTIONS.GOOD]}: </Text>
      <Text>{t('Good')}</Text>
      <Text> </Text>
      <Text color="cyan">{FEEDBACK_OPTION_KEYS[FEEDBACK_OPTIONS.BAD]}: </Text>
      <Text>{t('Bad')}</Text>
      <Text> </Text>
      <Text color="cyan">{FEEDBACK_OPTION_KEYS[FEEDBACK_OPTIONS.FINE]}: </Text>
      <Text>{t('Fine')}</Text>
      <Text> </Text>
      <Text color="cyan">
        {FEEDBACK_OPTION_KEYS[FEEDBACK_OPTIONS.DISMISS]}:{' '}
      </Text>
      <Text>{t('Dismiss')}</Text>
      <Text> </Text>
    </Box>
  </Box>
);
