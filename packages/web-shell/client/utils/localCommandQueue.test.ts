import { describe, expect, it, vi } from 'vitest';
import {
  appendOrDeferLocalUserMessage,
  isCommandPrompt,
} from './localCommandQueue';

// 【補足】このファイルの役割: utils/localCommandQueue.ts のテスト。
// - appendOrDeferLocalUserMessage: ローカルのスラッシュコマンド（/context 等）をトランスクリプト
//   （会話履歴の表示）に「ユーザー発言」としてエコー表示するかどうかを決める唯一の窓口。
//   ターン（モデルが応答中の 1 往復）のストリーミング中にユーザー行を挿入すると、
//   ターンの区切りと誤認されてツール数・トークン数の集計が壊れるため、ストリーミング中は抑止する。
// - isCommandPrompt: キューに入ったテキストが "/" や "!" で始まるコマンドかを判定する。
// 呼び出し元は App.tsx / components/ChatPane.tsx。
// テスト内の enqueue モックは一度も呼ばれないことを確認するためだけに用意されている
// （以前はストリーミング中にデーモンの保留キューへ積んでいたが、今は積まない仕様であることを固定する）。

describe('appendOrDeferLocalUserMessage', () => {
  // 【補足】ストリーミングしていなければ即座に append し、戻り値 false（＝呼び出し側は処理続行）。
  it('appends and returns false when no turn is streaming', () => {
    const append = vi.fn();
    const enqueue = vi.fn();

    const deferred = appendOrDeferLocalUserMessage(
      false,
      '/context',
      undefined,
      {
        append,
      },
    );

    expect(deferred).toBe(false);
    expect(append).toHaveBeenCalledExactlyOnceWith('/context');
    expect(enqueue).not.toHaveBeenCalled();
  });

  // 【補足】ストリーミング中は append もキュー投入もせず true（＝呼び出し側は副作用を実行せず中断）を返す。
  // ローカルコマンドをモデル向けプロンプトとして後から再送してはいけないため、キューにも積まない。
  it('suppresses local commands and returns true while a turn is streaming', () => {
    const append = vi.fn();
    const enqueue = vi.fn();

    const deferred = appendOrDeferLocalUserMessage(
      true,
      '/context',
      undefined,
      {
        append,
      },
    );

    expect(deferred).toBe(true);
    expect(enqueue).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  // 【補足】画像付きでも抑止時は何も積まない（画像だけがキューに残るような中途半端な状態を防ぐ）。
  it('does not enqueue images when suppressing', () => {
    const append = vi.fn();
    const enqueue = vi.fn();
    const images = [{ data: 'base64xx', media_type: 'image/png' }];

    appendOrDeferLocalUserMessage(true, '/stats', images, { append });

    expect(enqueue).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });
});

// 【補足】キューの「挿入（insert）」操作はテキストを実行中ターンへそのまま流し込むだけで、
// コマンドとしては実行されない。そのためコマンド判定された項目は insert を無効化する。
// その判定が正しく働くことを確認する。
describe('isCommandPrompt', () => {
  it('treats slash and shell prefixes as commands', () => {
    expect(isCommandPrompt('/context detail')).toBe(true);
    expect(isCommandPrompt('/stats')).toBe(true);
    expect(isCommandPrompt('!ls -la')).toBe(true);
    expect(isCommandPrompt('  /context')).toBe(true); // leading whitespace （先頭に空白があってもコマンド扱い）
  });

  it('treats prose as not a command', () => {
    expect(isCommandPrompt('summarize the project structure')).toBe(false);
    expect(isCommandPrompt('what does this do?')).toBe(false);
    expect(isCommandPrompt('')).toBe(false);
  });
});
