// 【補足】このファイルの役割: ./channel-selection.ts のユニットテスト。
// `qwen serve --channel <名前>`（CLI フラグ）や設定 `serve.channels` で指定されたチャネル名の一覧を、
// 内部表現 { mode: 'all' } / { mode: 'names', names } に正規化する処理を検証する。
// 正規化結果は ../commands/serve.ts や ./run-qwen-serve.ts でどのチャネルを起動するかの判断に使われるため、
// 空白・重複・'all' と個別名の混在といった入力の揺れを確実に弾く／吸収することが重要。
import { describe, expect, it } from 'vitest';
import {
  channelSelectionNames,
  isAllChannelSelectionName,
  normalizeServeChannelSelection,
} from './channel-selection.js';

// 【補足】normalizeServeChannelSelection(names, source?) の検証。
// 第 2 引数は エラーメッセージの先頭に出す「設定元」の名前（省略時は '--channel'）。
describe('normalizeServeChannelSelection', () => {
  // 【補足】フラグ未指定（undefined）と空配列は「チャネル指定なし」として undefined を返す。
  // 呼び出し側はこれを見て「チャネルを起動しない／設定値に任せる」と判断する。
  it('returns undefined when no channel flag is provided', () => {
    expect(normalizeServeChannelSelection(undefined)).toBeUndefined();
    expect(normalizeServeChannelSelection([])).toBeUndefined();
  });

  // 【補足】前後の空白を除去し、同じ名前の重複を最初の出現順を保って 1 つにまとめることを確認する。
  // 重複が残ると同じチャネルのワーカーを二重起動しかねない。
  it('trims and de-duplicates repeated channel names', () => {
    expect(
      normalizeServeChannelSelection([' telegram ', 'feishu', 'telegram']),
    ).toEqual({
      mode: 'names',
      names: ['telegram', 'feishu'],
    });
  });

  // 【補足】' all ' は「all という名前のチャネル」ではなく「設定済みの全チャネル」を表す特別な値として扱う。
  it('parses trimmed all as a dedicated selection mode', () => {
    expect(normalizeServeChannelSelection([' all '])).toEqual({ mode: 'all' });
  });

  // 【補足】空白だけの値はエラーにする（黙って無視すると指定ミスに気付けないため）。
  it('rejects empty channel values', () => {
    expect(() => normalizeServeChannelSelection(['telegram', ' '])).toThrow(
      '--channel requires a non-empty channel name.',
    );
  });

  // 【補足】設定ファイル由来（第 2 引数 'serve.channels'）の不正値では、エラー文の主語が設定キー名になる。
  // 一方 CLI 由来のエラー文（'--channel ...'、次のテスト）は変わらないことも合わせて保証する。
  it('identifies invalid persisted selections without changing CLI errors', () => {
    expect(() =>
      normalizeServeChannelSelection(['all', 'bot'], 'serve.channels'),
    ).toThrow('serve.channels all cannot be combined with channel names.');
  });

  // 【補足】'all' と個別名の併用は意味が曖昧なので拒否する。
  it('rejects all mixed with explicit channel names', () => {
    expect(() => normalizeServeChannelSelection(['all', 'telegram'])).toThrow(
      '--channel all cannot be combined with channel names.',
    );
  });
});

// 【補足】単一の名前が「all」センチネル（特別な目印の値）かどうかの判定。前後空白は許すが、'allx' のような
// 前方一致は all と見なさないことを確認する。
describe('isAllChannelSelectionName', () => {
  it('recognizes the trimmed all sentinel only', () => {
    expect(isAllChannelSelectionName(' all ')).toBe(true);
    expect(isAllChannelSelectionName('allx')).toBe(false);
  });
});

// 【補足】正規化済みの選択を、pidfile（デーモンの状態ファイル）やチャネルワーカーに渡す名前配列へ戻す処理。
describe('channelSelectionNames', () => {
  // 【補足】all モードは ['all'] に、names モードは同じ内容の配列になる。
  // 最後の not.toBe は「同値だが別インスタンス（コピー）」であることの確認。Java でいう equals は真だが
  // == は偽、の関係。呼び出し側が戻り値を変更しても元の選択が壊れないことを保証する。
  it('returns the pidfile and worker channel names for a selection', () => {
    const names = ['telegram', 'feishu'];

    expect(channelSelectionNames({ mode: 'all' })).toEqual(['all']);
    expect(channelSelectionNames({ mode: 'names', names })).toEqual(names);
    expect(channelSelectionNames({ mode: 'names', names })).not.toBe(names);
  });
});
