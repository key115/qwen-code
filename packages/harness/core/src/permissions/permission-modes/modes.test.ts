/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { PERMISSION_MODES, PermissionModes } from '../manager/decision/index.js';
import {
  PERMISSION_MODE_CYCLE,
  getNextPermissionMode,
  isAcceptEditsMode,
  isAutoMode,
  isDefaultMode,
  isDontAskMode,
  isPlanStateBlockedByMode,
  isYoloMode,
  parsePermissionMode,
  resolveEffectiveMode,
} from './modes.js';
import {
  permissionModeColor,
  permissionModeShortTitle,
  permissionModeSymbol,
  permissionModeTitle,
} from './display.js';

// 【補足】このファイルの役割: 権限モード（permission mode）関連の純粋関数をまとめて検証する。
// 権限モードとは「ツール実行のたびに確認ダイアログを出すか」を決めるセッション全体の設定で、
// Default（都度確認）/ AcceptEdits（編集は自動許可）/ Auto（分類器が判定）/ DontAsk（確認が要るものは拒否）/
// Yolo（全部許可）がある。対象は modes.ts（判定・パース・Shift+Tab 巡回・親子解決）と
// display.ts（UI 表示用のタイトル・色・記号）。どれも副作用のない関数なのでモックは使わない。
// 多くのテストが PERMISSION_MODES を for で総当たりしているのは、将来モードが追加されたときに
// 対応漏れを自動で検出するため。

// 【補足】isXxxMode() 系の判定関数（predicate = 真偽値を返す関数）の検証。
describe('predicates', () => {
  // 【補足】各判定関数 × 全モードの組み合わせで、自分のモードのときだけ true になることを確認する。
  // `as const` を付けると配列がタプル型（[関数, モード] の組）として推論され、分割代入で型が保たれる。
  it('each predicate accepts exactly its own mode', () => {
    const predicates = [
      [isDefaultMode, PermissionModes.Default],
      [isAcceptEditsMode, PermissionModes.AcceptEdits],
      [isAutoMode, PermissionModes.Auto],
      [isDontAskMode, PermissionModes.DontAsk],
      [isYoloMode, PermissionModes.Yolo],
    ] as const;

    for (const [predicate, own] of predicates) {
      for (const mode of PERMISSION_MODES) {
        expect(predicate(mode)).toBe(mode === own);
      }
    }
  });

  // 【補足】モード未設定（undefined）は Default 扱いになることを確認する。
  it('treats undefined as default', () => {
    expect(isDefaultMode(undefined)).toBe(true);
    expect(isAutoMode(undefined)).toBe(false);
  });

  // 【補足】DontAsk は確認ダイアログを出せないため、終了承認が必要なプランモードと両立しない。
  // それ以外のモードではプランモードが使えることを確認する。
  it('blocks plan state only under dontAsk', () => {
    for (const mode of PERMISSION_MODES) {
      expect(isPlanStateBlockedByMode(mode)).toBe(
        mode === PermissionModes.DontAsk,
      );
    }
  });
});

// 【補足】ユーザー入力（--permission-mode 引数、設定ファイル、エージェント定義）の文字列をモードに変換する処理の検証。
describe('parsePermissionMode', () => {
  it('accepts every canonical name', () => {
    for (const mode of PERMISSION_MODES) {
      expect(parsePermissionMode(mode)).toBe(mode);
    }
  });

  // 【補足】大文字小文字・ハイフン・アンダースコア・空白の違いは無視して同じモードに解決されること。
  it('accepts loose spellings of the same mode', () => {
    for (const spelling of [
      'acceptEdits',
      'accept-edits',
      'accept_edits',
      'ACCEPT EDITS',
    ]) {
      expect(parsePermissionMode(spelling)).toBe(PermissionModes.AcceptEdits);
    }
    expect(parsePermissionMode('DONT_ASK')).toBe(PermissionModes.DontAsk);
  });

  // 【補足】旧名称（yolo、bypass_permissions、accepting_edits）も後方互換のため受け付けること。
  it('maps the historical names', () => {
    expect(parsePermissionMode('yolo')).toBe(PermissionModes.Yolo);
    expect(parsePermissionMode('bypass_permissions')).toBe(
      PermissionModes.Yolo,
    );
    expect(parsePermissionMode('accepting_edits')).toBe(
      PermissionModes.AcceptEdits,
    );
  });

  // 【補足】'plan' は権限モードではなく別の「プラン状態」なので undefined。未知・空・undefined も
  // 例外を投げず undefined を返し、扱いは呼び出し側に任せる。
  it('rejects plan and unknown input', () => {
    expect(parsePermissionMode('plan')).toBeUndefined();
    expect(parsePermissionMode('nonsense')).toBeUndefined();
    expect(parsePermissionMode('')).toBeUndefined();
    expect(parsePermissionMode(undefined)).toBeUndefined();
  });
});

// 【補足】TUI で Shift+Tab を押したときのモード巡回順の検証。
describe('Shift+Tab cycle', () => {
  // 【補足】巡回配列が全モードをちょうど 1 回ずつ含むこと（並べ替えて比較するので順序は問わない）。
  it('covers every mode exactly once', () => {
    expect([...PERMISSION_MODE_CYCLE].sort()).toEqual(
      [...PERMISSION_MODES].sort(),
    );
  });

  // 【補足】厳しい → 緩い の順（DontAsk → Default → AcceptEdits → Yolo → Auto）に進み、
  // 最後の Auto の次は先頭の DontAsk に戻ることを確認する。
  it('walks strict → permissive and wraps around', () => {
    expect(getNextPermissionMode(PermissionModes.DontAsk)).toBe(
      PermissionModes.Default,
    );
    expect(getNextPermissionMode(PermissionModes.Default)).toBe(
      PermissionModes.AcceptEdits,
    );
    expect(getNextPermissionMode(PermissionModes.AcceptEdits)).toBe(
      PermissionModes.Yolo,
    );
    expect(getNextPermissionMode(PermissionModes.Yolo)).toBe(
      PermissionModes.Auto,
    );
    expect(getNextPermissionMode(PermissionModes.Auto)).toBe(
      PermissionModes.DontAsk,
    );
  });

  it('restarts at default for unknown input', () => {
    expect(getNextPermissionMode(undefined)).toBe(PermissionModes.Default);
  });
});

// 【補足】サブエージェント（子）が実際に使うモードを、親のモードと子の希望から決める処理の検証。
// 子が親の判断を勝手に覆せると、例えば DontAsk（確認を出さない約束）の親から確認を出す子が生まれてしまう。
describe('resolveEffectiveMode', () => {
  it('inherits the parent when the child declares nothing', () => {
    for (const parent of PERMISSION_MODES) {
      expect(resolveEffectiveMode(parent, undefined)).toBe(parent);
    }
  });

  // 【補足】親が Default（特に判断していない）なら、子は自分のモードを選べる。
  it('lets a child of a default parent pick its own mode', () => {
    for (const child of PERMISSION_MODES) {
      expect(resolveEffectiveMode(PermissionModes.Default, child)).toBe(child);
    }
  });

  // 【補足】親が Default 以外なら、子が何を指定しても親のモードが優先される。
  it('never lets a child override a parent that already decided', () => {
    const undemotable = [
      PermissionModes.DontAsk,
      PermissionModes.Yolo,
      PermissionModes.AcceptEdits,
      PermissionModes.Auto,
    ];
    for (const parent of undemotable) {
      for (const child of PERMISSION_MODES) {
        expect(resolveEffectiveMode(parent, child)).toBe(parent);
      }
    }
  });
});

// 【補足】display.ts の UI 表示用ヘルパーの検証。
describe('display', () => {
  // 【補足】全モードに表示名・短い表示名・色（#RRGGBB 形式）があることを確認する。
  it('gives every mode a title, short title and colour', () => {
    for (const mode of PERMISSION_MODES) {
      expect(permissionModeTitle(mode)).not.toBe('');
      expect(permissionModeShortTitle(mode)).not.toBe('');
      expect(permissionModeColor(mode)).toMatch(/^#[0-9A-F]{6}$/i);
    }
  });

  // 【補足】確認ダイアログを出さないモード（Yolo/DontAsk/Auto）には注意を促す記号が付き、
  // 通常どおり確認するモード（Default/AcceptEdits）には付かないことを確認する。
  it('marks the zero-popup modes with a symbol and the safe ones without', () => {
    for (const mode of [
      PermissionModes.Yolo,
      PermissionModes.DontAsk,
      PermissionModes.Auto,
    ]) {
      expect(permissionModeSymbol(mode)).not.toBe('');
    }
    expect(permissionModeSymbol(PermissionModes.Default)).toBe('');
    expect(permissionModeSymbol(PermissionModes.AcceptEdits)).toBe('');
  });

  it('falls back to default for undefined', () => {
    expect(permissionModeTitle(undefined)).toBe(
      permissionModeTitle(PermissionModes.Default),
    );
  });
});
