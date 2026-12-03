import { describe, expect, it } from 'vitest';
import {
  EXECUTION_APPROVAL_MODES,
  parsePlanCommand,
  resolveApprovalModes,
} from './planMode';

// 【補足】このファイルの役割: utils/planMode.ts のテスト。
// Plan モードは「まず計画だけ立て、ファイル変更などは実行しない」作業フロー。
// 一方、承認モード（approval mode: default / auto-edit / auto / yolo）は
// ツール実行時にどこまで自動承認するかの権限設定で、両者は別概念として扱う。
// - parsePlanCommand: `/plan` コマンドの引数を解釈して ON/OFF や初回プロンプトを返す。
// - resolveApprovalModes: ホスト（デーモン/SDK）が広告する承認モード一覧を検証・正規化する
//   （hooks/useApprovalModes.ts から呼ばれる）。

describe('Plan commands', () => {
  // 【補足】実行権限の選択肢に 'plan' が含まれないこと（Plan は権限ではなくワークフローだから）。
  it('keeps workflow out of execution permissions', () => {
    expect(EXECUTION_APPROVAL_MODES).toEqual([
      'default',
      'auto-edit',
      'auto',
      'yolo',
    ]);
  });

  // 【補足】[引数, 現在 Plan が有効か, 期待結果] の組。
  // 例: 引数なしの `/plan` はトグル（無効→有効、有効→無効）。'on'/'OFF'/'exit' は大文字小文字・前後空白を無視。
  // それ以外の文字列は「Plan を有効にしてその文をプロンプトとして送る」と解釈される。
  it.each([
    ['', false, { enabled: true }],
    ['', true, { enabled: false }],
    [' on ', true, { enabled: true }],
    ['OFF', true, { enabled: false }],
    ['exit', true, { enabled: false }],
    [
      'design this feature',
      false,
      { enabled: true, prompt: 'design this feature' },
    ],
  ])('parses %j from enabled=%s', (args, enabled, expected) => {
    expect(parsePlanCommand(args, enabled)).toEqual(expected);
  });
});

describe('approval mode choices', () => {
  // 【補足】ホストが一覧を送ってこない・配列でない不正値のときは、全モードを提示する（後方互換のため）。
  it.each([undefined, null, 'auto', {}])(
    'defaults malformed or absent %j to all modes',
    (value) => {
      expect(resolveApprovalModes(value)).toEqual([
        'default',
        'auto-edit',
        'auto',
        'yolo',
      ]);
    },
  );

  it('keeps canonical order and ignores duplicates, unknown values and Plan', () => {
    expect(
      resolveApprovalModes(['auto', 'plan', 'default', 'auto', 'bogus']),
    ).toEqual(['default', 'auto']);
  });

  // 【補足】配列としては正しいが有効なモードが 1 つも残らない場合は「空」を返す
  // （不正値のときの全モード fallback とは区別される点に注意）。
  it.each([{ values: [] }, { values: ['plan', 'bogus'] }])(
    'offers no modes for $values',
    ({ values }) => {
      expect(resolveApprovalModes(values)).toEqual([]);
    },
  );

  // Host-skew pin: the vocabulary is a build-time mirror of the SDK list, so
  // a host SDK advertising an extra mode has it dropped by the sanitizing
  // intersection (same rule as 'bogus' above). In-repo drift is pinned by
  // constants/approvalModes.test.ts; cross-version skew is a documented
  // limitation, not a silent surprise.
  //
  // 日本語
  // ホストとのバージョンずれ（host skew）を固定するテスト: モードの語彙は SDK の一覧を
  // ビルド時に写したもの（mirror）なので、より新しいホスト SDK が追加のモードを広告しても、
  // 許可リストとの積集合（sanitizing intersection）で落とされる（上の 'bogus' と同じ規則）。
  // リポジトリ内でのずれは constants/approvalModes.test.ts で固定しており、
  // バージョン間のずれは「黙って起きる驚き」ではなく文書化された制約として扱う。
  it('drops modes a newer host SDK advertises beyond the mirror', () => {
    expect(resolveApprovalModes(['plan', 'readonly'])).toEqual([]);
    expect(resolveApprovalModes(['default', 'readonly'])).toEqual(['default']);
  });
});
