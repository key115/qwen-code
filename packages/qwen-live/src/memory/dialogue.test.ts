/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  MemoryDialogueCollector,
  type MemoryDialogueEvent,
} from './dialogue.js';
import { DialogueRecorder, type DialogueTurn } from './recorder.js';

// 【補足】このファイルの役割: MemoryDialogueCollector（memory/dialogue.ts）のテスト。
// Realtime 音声対話では「ユーザー発話の文字起こし（ASR: 音声認識）」が応答より後に届いたり、
// 複数の入力のイベントが入り乱れて届いたりする。Collector は入力アイテム ID（inputItemId）ごとに
// それらを突き合わせ、「ユーザー → filler（つなぎ発話）→ 本回答」の正しい順序で記録先へ渡す。
// ここでは順不同の到着、重複イベント、遅延イベント、欠落した ASR、上限超過、close 後の挙動を検証する。

// 【補足】テスト用の組み立て。Collector の出力先（sink）に本物の DialogueRecorder（recorder.ts）を
// つなぎ、最終的に組み上がる「ターン（ユーザー発話と応答の組）」を確認できるようにする。
// recordUser / recordAssistant は vi.fn で包んであるので、「いつ・何回・どの引数で呼ばれたか」も検査できる。
// finish() は Collector を close して recorder の残りを flush し、ターンを比較しやすい形に変換して返す。
function fixture() {
  const turns: DialogueTurn[] = [];
  const recorder = new DialogueRecorder();
  const recordUser = vi.fn((text: string) => {
    const result = recorder.onUserText(text);
    if (result.turn) turns.push(result.turn);
  });
  const recordAssistant = vi.fn(
    (
      text: string,
      options: { source: 'normal' | 'filler'; interrupted: boolean },
    ) => {
      const result = recorder.onAssistantText(text, options);
      if (result.turn) turns.push(result.turn);
    },
  );
  const collector = new MemoryDialogueCollector({
    recordUser,
    recordAssistant,
  });
  const finish = () => {
    collector.close();
    const result = recorder.flush();
    if (result.turn) turns.push(result.turn);
    return turns.map((turn) => ({
      user: turn.userText,
      answer: turn.asstText,
      interrupted: turn.interrupted,
    }));
  };
  return { collector, recordUser, recordAssistant, turns, finish };
}

// 【補足】イベントを簡潔に作るヘルパー。user() はユーザー発話、answer() はアシスタント応答
// （既定は本回答 'normal'・割り込み無し）。
function user(inputItemId: string, text: string): MemoryDialogueEvent {
  return { inputItemId, role: 'user', text };
}

function answer(
  inputItemId: string,
  text: string,
  source: 'normal' | 'filler' = 'normal',
  interrupted = false,
): MemoryDialogueEvent {
  return { inputItemId, role: 'assistant', text, source, interrupted };
}

describe('MemoryDialogueCollector', () => {
  // 【補足】ユーザー発話と応答のどちらが先に届いても、同じ 1 ターンになることを確認する。
  // 応答が先に届いた場合は、ユーザー発話が届くまで sink を一切呼ばずに保留する
  // （先に応答を記録するとターンの起点が崩れるため）。
  it.each(['user-first', 'answer-first'] as const)(
    'pairs a normal response when its transcript is %s',
    (order) => {
      const { collector, recordUser, recordAssistant, finish } = fixture();
      collector.beginInput('input-1');
      if (order === 'answer-first') {
        collector.accept(answer('input-1', 'Your meeting is tomorrow.'));
        expect(recordUser).not.toHaveBeenCalled();
        expect(recordAssistant).not.toHaveBeenCalled();
        collector.accept(user('input-1', 'When is my meeting?'));
      } else {
        collector.accept(user('input-1', 'When is my meeting?'));
        collector.accept(answer('input-1', 'Your meeting is tomorrow.'));
      }
      expect(finish()).toEqual([
        {
          user: 'When is my meeting?',
          answer: 'Your meeting is tomorrow.',
          interrupted: false,
        },
      ]);
    },
  );

  // 【補足】入力 first / second の順に登録し、second のイベントが先に揃っても、
  // first のユーザー発話が届くまでは何も出力しない（入力順を守るため）。
  // first の ASR が届いた時点で first → second の順にまとめて出力されることを確認する。
  it('holds later inputs until earlier ASR arrives and emits in input order', () => {
    const { collector, recordUser, recordAssistant, finish } = fixture();
    collector.beginInput('first');
    collector.beginInput('second');
    collector.accept(user('second', 'Second question'));
    collector.accept(answer('second', 'Second answer'));
    collector.accept(answer('first', 'First answer'));
    expect(recordUser).not.toHaveBeenCalled();
    expect(recordAssistant).not.toHaveBeenCalled();
    collector.accept(user('first', 'First question'));
    expect(recordUser.mock.calls).toEqual([
      ['First question'],
      ['Second question'],
    ]);
    expect(finish()).toEqual([
      { user: 'First question', answer: 'First answer', interrupted: false },
      { user: 'Second question', answer: 'Second answer', interrupted: false },
    ]);
  });

  // 【補足】filler（「確認します」等のつなぎ発話）は最初の 1 件だけ記録され、ターンはまだ確定しない（turns は空）。
  // 後から本回答が届くと、それがターンの応答として filler を置き換える。
  it('keeps filler provisional and replaces it with the final normal answer', () => {
    const { collector, turns, recordAssistant, finish } = fixture();
    collector.beginInput('request');
    collector.accept(user('request', 'What is in the picture?'));
    collector.accept(answer('request', 'Let me check.', 'filler'));
    collector.accept(
      answer('request', 'Another tool acknowledgement.', 'filler'),
    );
    expect(turns).toEqual([]);
    expect(recordAssistant).toHaveBeenCalledExactlyOnceWith('Let me check.', {
      source: 'filler',
      interrupted: false,
    });
    collector.accept(answer('request', 'There is a blue cup.'));
    expect(finish()).toEqual([
      {
        user: 'What is in the picture?',
        answer: 'There is a blue cup.',
        interrupted: false,
      },
    ]);
  });

  // 【補足】応答が ASR より先に届いて保留された場合でも、filler / normal の区別と
  // interrupted（ユーザーの割り込みで応答が途中で止まった）フラグが失われずに渡されることを確認する。
  it('preserves filler and interrupted flags when a response precedes its ASR', () => {
    const { collector, recordAssistant, finish } = fixture();
    collector.beginInput('request');
    collector.accept(answer('request', 'Looking it up.', 'filler'));
    collector.accept(answer('request', 'The first finding is', 'normal', true));
    collector.accept(user('request', 'Tell me what you found.'));
    expect(recordAssistant.mock.calls).toEqual([
      ['Looking it up.', { source: 'filler', interrupted: false }],
      ['The first finding is', { source: 'normal', interrupted: true }],
    ]);
    expect(finish()).toEqual([
      {
        user: 'Tell me what you found.',
        answer: 'The first finding is',
        interrupted: true,
      },
    ]);
  });

  // 【補足】前のターンが本回答を得ないまま次のユーザー発話が来たら、前のターンはその時点の内容
  // （応答なし、または filler のみ）で確定させる。その後に遅れて届いた前ターンの本回答は捨てる
  // （既に確定したターンを書き換えたり、次のターンに誤って紐づけたりしないため）。
  it.each(['empty', 'filler'] as const)(
    'settles an %s previous turn on the next user and discards its late response',
    (previous) => {
      const { collector, finish } = fixture();
      collector.beginInput('first');
      collector.accept(user('first', 'First question'));
      if (previous === 'filler') {
        collector.accept(answer('first', 'Please wait.', 'filler'));
      }
      collector.beginInput('second');
      collector.accept(user('second', 'Second question'));
      collector.accept(answer('first', 'Late first answer'));
      collector.accept(answer('second', 'Second answer'));
      expect(finish()).toEqual([
        {
          user: 'First question',
          answer: previous === 'filler' ? 'Please wait.' : '',
          interrupted: false,
        },
        {
          user: 'Second question',
          answer: 'Second answer',
          interrupted: false,
        },
      ]);
    },
  );

  // 【補足】応答の無い保留中の入力が複数あるとき、ASR が逆順に届いても発話と応答を取り違えないことを確認する。
  // third の応答は third に、遅れた second の応答は（既に second が確定済みなので）捨てられる。
  it('does not mispair later ASR when multiple pending utterances lack an answer', () => {
    const { collector, finish } = fixture();
    collector.beginInput('first');
    collector.beginInput('second');
    collector.beginInput('third');
    collector.accept(user('third', 'Third question'));
    collector.accept(answer('third', 'Third answer'));
    collector.accept(user('second', 'Second question'));
    collector.accept(user('first', 'First question'));
    collector.accept(answer('second', 'Late second answer'));
    expect(finish()).toEqual([
      { user: 'First question', answer: '', interrupted: false },
      { user: 'Second question', answer: '', interrupted: false },
      { user: 'Third question', answer: 'Third answer', interrupted: false },
    ]);
  });

  // 【補足】同じ ID の beginInput・ユーザー発話・本回答が重複して届いても最初の 1 件だけを使う。
  // また、完了済みの ID は null として覚えておくため、同じ ID で再び beginInput しても枠は作り直されず、
  // 遅れて届いた文字起こしで新しいターンが生まれないことを確認する。
  it('deduplicates user/final events and never reopens a retired input', () => {
    const { collector, recordUser, recordAssistant, finish } = fixture();
    collector.beginInput('once');
    collector.beginInput('once');
    collector.accept(user('once', 'Original question'));
    collector.accept(user('once', 'Duplicate transcription'));
    collector.accept(answer('once', 'Original answer'));
    collector.accept(answer('once', 'Duplicate final'));
    collector.beginInput('once');
    collector.accept(user('once', 'Late transcription'));
    expect(recordUser).toHaveBeenCalledOnce();
    expect(recordAssistant).toHaveBeenCalledOnce();
    expect(finish()).toEqual([
      {
        user: 'Original question',
        answer: 'Original answer',
        interrupted: false,
      },
    ]);
  });

  // 【補足】ASR が届かない入力（missing）があると、後続の入力（known）も出力されずに詰まる。
  // flush() は分かっている発話を強制的に吐き出し、ユーザー発話の無い missing は捨てる
  // （ユーザー発話の無い応答だけではターンにならないため）。flush 後は missing の遅延 ASR を受け付けず、
  // 新しく登録された入力だけを受け付けることを確認する。
  it('flushes known later text past missing ASR, then accepts only new inputs', () => {
    const { collector, recordUser, finish } = fixture();
    collector.beginInput('missing');
    collector.accept(answer('missing', 'Answer with no reliable user text'));
    collector.beginInput('known');
    collector.accept(user('known', 'A known question'));
    collector.accept(answer('known', 'A known answer'));
    expect(recordUser).not.toHaveBeenCalled();
    collector.flush();
    collector.accept(user('missing', 'Late missing transcript'));
    collector.beginInput('next');
    collector.accept(user('next', 'New after flush'));
    expect(finish()).toEqual([
      {
        user: 'A known question',
        answer: 'A known answer',
        interrupted: false,
      },
      { user: 'New after flush', answer: '', interrupted: false },
    ]);
  });

  // 【補足】beginInput で登録されていない ID（例: 前の接続から遅れて来たイベント）は無視する。
  // close() 後は、新規登録・遅延応答・flush・二重 close のいずれも何もしない（inert）ことを確認する。
  it('ignores unregistered input IDs and becomes inert after close', () => {
    const { collector, recordUser, recordAssistant, finish } = fixture();
    collector.accept(user('old-attachment', 'Old user text'));
    collector.accept(answer('old-attachment', 'Old answer'));
    collector.beginInput('registered');
    collector.accept(user('registered', 'Keep this'));
    collector.accept(
      answer('registered', 'Partial acknowledgement', 'filler', true),
    );
    expect(finish()).toEqual([
      {
        user: 'Keep this',
        answer: 'Partial acknowledgement',
        interrupted: true,
      },
    ]);
    collector.beginInput('after-close');
    collector.accept(user('after-close', 'Must not be recorded'));
    collector.accept(answer('registered', 'Late final answer'));
    collector.flush();
    collector.close();
    expect(recordUser).toHaveBeenCalledOnce();
    expect(recordAssistant).toHaveBeenCalledOnce();
  });

  // 【補足】追跡する入力の上限（CAPACITY = 256）の確認。ASR が来ない入力が溜まり続けてもメモリを食い潰さないよう、
  // 上限に達すると最古の枠を（分かっている発話があれば記録してから）捨てる。
  // 1. 256 件登録し、最後の input-255 にだけユーザー発話を入れる（先頭が未解決なので出力されない）
  // 2. さらに 256 件登録すると古い枠が順に押し出され、input-255 の発話が押し出し時に記録される
  // 3. 押し出された ID（input-0、input-255）に後から届いたイベントは無視される
  it('bounds missing input placeholders and flushes the retained known input', () => {
    const { collector, recordUser, finish } = fixture();
    for (let index = 0; index < 256; index += 1) {
      collector.beginInput(`input-${index}`);
    }
    collector.accept(user('input-255', 'Still retained'));
    expect(recordUser).not.toHaveBeenCalled();
    for (let index = 256; index < 512; index += 1) {
      collector.beginInput(`input-${index}`);
    }
    expect(recordUser.mock.calls).toEqual([['Still retained']]);
    collector.accept(user('input-0', 'Evicted input must not return'));
    collector.accept(answer('input-255', 'Late evicted answer'));
    collector.accept(user('input-511', 'Newest known'));
    expect(finish()).toEqual([
      { user: 'Still retained', answer: '', interrupted: false },
      { user: 'Newest known', answer: '', interrupted: false },
    ]);
  });

  // 【補足】雑音などで ASR の結果が空（空白のみ）だった入力は、記録不要として完了扱いにし、
  // 後続の入力をブロックしないことを確認する。また、source が 'normal'/'filler' 以外（'synthetic' など
  // システム側の合成アナウンス）の応答は記録せず、source 省略時は本回答として扱う。前後の空白は trim される。
  // `as unknown as MemoryDialogueEvent` は型上は許されない値をわざと渡すための強制キャスト。
  it('retires empty final ASR without blocking later dialogue and rejects synthetic answers', () => {
    const { collector, finish, turns } = fixture();
    collector.beginInput('noise');
    collector.beginInput('question');
    collector.accept(user('question', '  Real question  '));
    collector.accept({
      ...answer('question', 'Synthetic announcement'),
      source: 'synthetic',
    } as unknown as MemoryDialogueEvent);
    collector.accept({
      inputItemId: 'question',
      role: 'assistant',
      text: '  Actual answer  ',
    });
    expect(turns).toEqual([]);
    collector.accept(user('noise', '  '));
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({
      userText: 'Real question',
      asstText: 'Actual answer',
      interrupted: false,
    });
    collector.accept(
      user('noise', 'Duplicate late ASR must not reopen this input'),
    );
    expect(finish()).toEqual([
      {
        user: 'Real question',
        answer: 'Actual answer',
        interrupted: false,
      },
    ]);
  });
});
