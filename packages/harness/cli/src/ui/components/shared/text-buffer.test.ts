/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import stripAnsi from 'strip-ansi';
import { act } from 'react';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  renderHook,
  renderHookWithProviders,
} from '../../../test-utils/render.js';

import type {
  Viewport,
  TextBuffer,
  TextBufferState,
  TextBufferAction,
  Transformation,
  VisualLayout,
  TextBufferOptions,
} from './text-buffer.js';
import {
  useTextBuffer,
  offsetToLogicalPos,
  logicalPosToOffset,
  textBufferReducer,
  findWordEndInLine,
  findNextWordStartInLine,
  findNextBigWordStartInLine,
  findPrevBigWordStartInLine,
  findBigWordEndInLine,
  isWordCharStrict,
  calculateTransformationsForLine,
  calculateTransformedLine,
  getTransformUnderCursor,
  getTransformedImagePath,
} from './text-buffer.js';
import { cpLen } from '../../utils/textUtils.js';
import * as editorUtils from '../../utils/editorUtils.js';
import { escapePath, type PastedContent } from '@qwen-code/core';
import type { Key } from '../../contexts/KeypressContext.js';
import { KILL_LINE_CASES } from './killLineFixture.js';

const defaultVisualLayout: VisualLayout = {
  visualLines: [''],
  logicalToVisualMap: [[[0, 0]]],
  visualToLogicalMap: [[0, 0]],
  transformedToLogicalMaps: [[]],
  visualToTransformedMap: [],
};

const initialState: TextBufferState = {
  lines: [''],
  cursorRow: 0,
  cursorCol: 0,
  preferredCol: null,
  undoStack: [],
  redoStack: [],
  clipboard: null,
  selectionAnchor: null,
  viewportWidth: 80,
  viewportHeight: 24,
  transformationsByLine: [[]],
  visualLayout: defaultVisualLayout,
  pastedContent: {},
  expandedPaste: null,
  yankRegister: null,
  imagePastedContent: {},
  nextImagePasteId: 0,
};

/**
 * Helper to create a TextBufferState with properly calculated transformations.
 */
// 各変換を正しく計算した TextBufferState を作る補助関数。
function createStateWithTransformations(
  partial: Partial<TextBufferState>,
): TextBufferState {
  const state = { ...initialState, ...partial };
  return {
    ...state,
    transformationsByLine: state.lines.map((l) =>
      calculateTransformationsForLine(l),
    ),
  };
}

describe('textBufferReducer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should return the initial state if state is undefined', async () => {
    const action = { type: 'unknown_action' } as unknown as TextBufferAction;
    const state = textBufferReducer(initialState, action);
    expect(state).toHaveOnlyValidCharacters();
    expect(state).toEqual(initialState);
  });

  it('resolves a background image preparation only for the current identity', () => {
    const deferred: PastedContent = {
      id: 0,
      type: 'image',
      content: '',
      sourcePath: '/tmp/image.png',
      preparationId: 'current-preparation',
    };
    const prepared: PastedContent = {
      ...deferred,
      content: Buffer.from('prepared').toString('base64'),
      mediaType: 'image/png',
      isImageContentPrepared: true,
    };
    const state = createStateWithTransformations({
      imagePastedContent: { 0: deferred },
      nextImagePasteId: 1,
    });

    const resolved = textBufferReducer(state, {
      type: 'resolve_image_paste',
      payload: {
        id: 0,
        preparationId: 'current-preparation',
        content: prepared,
      },
    });

    expect(resolved.imagePastedContent[0]).toEqual(prepared);
  });

  it('ignores a stale image preparation after the paste id is reused', () => {
    const current: PastedContent = {
      id: 0,
      type: 'image',
      content: '',
      sourcePath: '/tmp/new-image.png',
      preparationId: 'new-preparation',
    };
    const state = createStateWithTransformations({
      imagePastedContent: { 0: current },
      nextImagePasteId: 1,
    });

    const resolved = textBufferReducer(state, {
      type: 'resolve_image_paste',
      payload: {
        id: 0,
        preparationId: 'old-preparation',
        content: {
          id: 0,
          type: 'image',
          content: Buffer.from('stale').toString('base64'),
          sourcePath: '/tmp/old-image.png',
          preparationId: 'old-preparation',
        },
      },
    });

    expect(resolved).toBe(state);
    expect(resolved.imagePastedContent[0]).toEqual(current);
  });

  it('does not reuse image ids after tracked images are cleared', () => {
    const state = createStateWithTransformations({
      imagePastedContent: {
        2: { id: 2, type: 'image', content: '' },
      },
      nextImagePasteId: 3,
    });

    const cleared = textBufferReducer(state, { type: 'clear_image_pastes' });

    expect(cleared.imagePastedContent).toEqual({});
    expect(cleared.nextImagePasteId).toBe(3);
  });

  describe('Big Word Navigation Helpers', () => {
    describe('findNextBigWordStartInLine (W)', () => {
      it('should skip non-whitespace and then whitespace', async () => {
        expect(findNextBigWordStartInLine('hello world', 0)).toBe(6);
        expect(findNextBigWordStartInLine('hello.world test', 0)).toBe(12);
        expect(findNextBigWordStartInLine('   test', 0)).toBe(3);
        expect(findNextBigWordStartInLine('test   ', 0)).toBe(null);
      });
    });

    describe('findPrevBigWordStartInLine (B)', () => {
      it('should skip whitespace backwards then non-whitespace', async () => {
        expect(findPrevBigWordStartInLine('hello world', 6)).toBe(0);
        expect(findPrevBigWordStartInLine('hello.world test', 12)).toBe(0);
        expect(findPrevBigWordStartInLine('   test', 3)).toBe(null); // At start of word（単語の先頭。）
        expect(findPrevBigWordStartInLine('   test', 4)).toBe(3); // Inside word（単語の途中。）
        expect(findPrevBigWordStartInLine('test   ', 6)).toBe(0);
      });
    });

    describe('findBigWordEndInLine (E)', () => {
      it('should find end of current big word', async () => {
        expect(findBigWordEndInLine('hello world', 0)).toBe(4);
        expect(findBigWordEndInLine('hello.world test', 0)).toBe(10);
        expect(findBigWordEndInLine('hello.world test', 11)).toBe(15);
      });

      it('should skip whitespace if currently on whitespace', async () => {
        expect(findBigWordEndInLine('hello   world', 5)).toBe(12);
      });

      it('should find next big word end if at end of current', async () => {
        expect(findBigWordEndInLine('hello world', 4)).toBe(10);
      });
    });
  });

  describe('set_text action', () => {
    it('should set new text and move cursor to the end', async () => {
      const action: TextBufferAction = {
        type: 'set_text',
        payload: 'hello\nworld',
      };
      const state = textBufferReducer(initialState, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['hello', 'world']);
      expect(state.cursorRow).toBe(1);
      expect(state.cursorCol).toBe(5);
      expect(state.undoStack.length).toBe(1);
    });

    it('should not create an undo snapshot if pushToUndo is false', async () => {
      const action: TextBufferAction = {
        type: 'set_text',
        payload: 'no undo',
        pushToUndo: false,
      };
      const state = textBufferReducer(initialState, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['no undo']);
      expect(state.undoStack.length).toBe(0);
    });
  });

  describe('insert action', () => {
    it('should insert a character', async () => {
      const action: TextBufferAction = { type: 'insert', payload: 'a' };
      const state = textBufferReducer(initialState, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['a']);
      expect(state.cursorCol).toBe(1);
    });

    it('should insert a newline', async () => {
      const stateWithText = { ...initialState, lines: ['hello'] };
      const action: TextBufferAction = { type: 'insert', payload: '\n' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['', 'hello']);
      expect(state.cursorRow).toBe(1);
      expect(state.cursorCol).toBe(0);
    });
  });

  describe('insert action with options', () => {
    it('should filter input using inputFilter option', async () => {
      const action: TextBufferAction = { type: 'insert', payload: 'a1b2c3' };
      const options: TextBufferOptions = {
        inputFilter: (text) => text.replace(/[0-9]/g, ''),
      };
      const state = textBufferReducer(initialState, action, options);
      expect(state.lines).toEqual(['abc']);
      expect(state.cursorCol).toBe(3);
    });

    it('should strip newlines when singleLine option is true', async () => {
      const action: TextBufferAction = {
        type: 'insert',
        payload: 'hello\nworld',
      };
      const options: TextBufferOptions = { singleLine: true };
      const state = textBufferReducer(initialState, action, options);
      expect(state.lines).toEqual(['helloworld']);
      expect(state.cursorCol).toBe(10);
    });

    it('should apply both inputFilter and singleLine options', async () => {
      const action: TextBufferAction = {
        type: 'insert',
        payload: 'h\ne\nl\nl\no\n1\n2\n3',
      };
      const options: TextBufferOptions = {
        singleLine: true,
        inputFilter: (text) => text.replace(/[0-9]/g, ''),
      };
      const state = textBufferReducer(initialState, action, options);
      expect(state.lines).toEqual(['hello']);
      expect(state.cursorCol).toBe(5);
    });
  });

  describe('add_pasted_content action', () => {
    it('should add content to pastedContent Record', async () => {
      const action: TextBufferAction = {
        type: 'add_pasted_content',
        payload: { id: '[Pasted Text: 6 lines]', text: 'large content' },
      };
      const state = textBufferReducer(initialState, action);
      expect(state.pastedContent).toEqual({
        '[Pasted Text: 6 lines]': 'large content',
      });
    });
  });

  describe('restore_snapshot action', () => {
    const snapshot = {
      lines: ['stashed draft', 'second line'],
      cursorRow: 1,
      cursorCol: 4,
      pastedContent: { '[Pasted Text: 3 lines]': 'a\nb\nc' },
      expandedPaste: null,
      imagePastedContent: {},
      nextImagePasteId: 2,
    };

    it('restores text, cursor and both paste maps', () => {
      const state = textBufferReducer(initialState, {
        type: 'restore_snapshot',
        payload: snapshot,
      });

      expect(state.lines).toEqual(['stashed draft', 'second line']);
      expect(state.cursorRow).toBe(1);
      expect(state.cursorCol).toBe(4);
      expect(state.pastedContent).toEqual({
        '[Pasted Text: 3 lines]': 'a\nb\nc',
      });
      expect(state.preferredCol).toBeNull();
      expect(state.selectionAnchor).toBeNull();
    });

    it('keeps nextImagePasteId monotonic so ids are never reissued', () => {
      // Stash at id 2, paste another image (id 3), then restore: the counter
      // must not fall back to 2 and hand out a colliding id.
      // ID 2 の時点で退避し、別の画像を貼り付けて ID 3 を割り当てた後に復元する。
      // カウンターが 2 に戻って重複する ID を発行してはいけない。
      const afterNewPaste: TextBufferState = {
        ...initialState,
        nextImagePasteId: 3,
      };

      const state = textBufferReducer(afterNewPaste, {
        type: 'restore_snapshot',
        payload: snapshot,
      });

      expect(state.nextImagePasteId).toBe(3);
    });
  });

  describe('backspace action', () => {
    it('should remove a character', async () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['a'],
        cursorRow: 0,
        cursorCol: 1,
      };
      const action: TextBufferAction = { type: 'backspace' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['']);
      expect(state.cursorCol).toBe(0);
    });

    it('should join lines if at the beginning of a line', async () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello', 'world'],
        cursorRow: 1,
        cursorCol: 0,
      };
      const action: TextBufferAction = { type: 'backspace' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();
      expect(state.lines).toEqual(['helloworld']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(5);
    });
  });

  describe('atomic placeholder deletion', () => {
    describe('paste placeholders', () => {
      it('backspace at end of paste placeholder removes entire placeholder', async () => {
        const placeholder = '[Pasted Text: 6 lines]';
        const stateWithPlaceholder = createStateWithTransformations({
          lines: [placeholder],
          cursorRow: 0,
          cursorCol: placeholder.length, // cursor at end（カーソルは末尾。）
          pastedContent: {
            [placeholder]: 'line1\nline2\nline3\nline4\nline5\nline6',
          },
        });
        const action: TextBufferAction = { type: 'backspace' };
        const state = textBufferReducer(stateWithPlaceholder, action);
        expect(state).toHaveOnlyValidCharacters();
        expect(state.lines).toEqual(['']);
        expect(state.cursorCol).toBe(0);
        // pastedContent should be cleaned up
        // pastedContent が消去されること。
        expect(state.pastedContent[placeholder]).toBeUndefined();
      });

      it('delete at start of paste placeholder removes entire placeholder', async () => {
        const placeholder = '[Pasted Text: 6 lines]';
        const stateWithPlaceholder = createStateWithTransformations({
          lines: [placeholder],
          cursorRow: 0,
          cursorCol: 0, // cursor at start（カーソルは先頭。）
          pastedContent: {
            [placeholder]: 'line1\nline2\nline3\nline4\nline5\nline6',
          },
        });
        const action: TextBufferAction = { type: 'delete' };
        const state = textBufferReducer(stateWithPlaceholder, action);
        expect(state).toHaveOnlyValidCharacters();
        expect(state.lines).toEqual(['']);
        expect(state.cursorCol).toBe(0);
        // pastedContent should be cleaned up
        // pastedContent が消去されること。
        expect(state.pastedContent[placeholder]).toBeUndefined();
      });

      it('backspace inside paste placeholder does normal deletion', async () => {
        const placeholder = '[Pasted Text: 6 lines]';
        const stateWithPlaceholder = createStateWithTransformations({
          lines: [placeholder],
          cursorRow: 0,
          cursorCol: 10, // cursor in middle（カーソルは途中。）
          pastedContent: {
            [placeholder]: 'line1\nline2\nline3\nline4\nline5\nline6',
          },
        });
        const action: TextBufferAction = { type: 'backspace' };
        const state = textBufferReducer(stateWithPlaceholder, action);
        expect(state).toHaveOnlyValidCharacters();
        // Should only delete one character
        // 削除するのは 1 文字だけ。
        expect(state.lines[0].length).toBe(placeholder.length - 1);
        expect(state.cursorCol).toBe(9);
        // pastedContent should NOT be cleaned up (placeholder is broken)
        // プレースホルダーが壊れているため、pastedContent は消去しないこと。
        expect(state.pastedContent[placeholder]).toBeDefined();
      });
    });

    describe('image placeholders', () => {
      const imagePasteContent = {
        id: 1,
        type: 'image',
        content: 'base64-image',
        mediaType: 'image/png',
      } satisfies PastedContent;

      it('backspace at end of image path removes entire path', async () => {
        const imagePath = '@test.png';
        const stateWithImage = createStateWithTransformations({
          lines: [imagePath],
          cursorRow: 0,
          cursorCol: imagePath.length, // cursor at end（カーソルは末尾。）
        });
        const action: TextBufferAction = { type: 'backspace' };
        const state = textBufferReducer(stateWithImage, action);
        expect(state).toHaveOnlyValidCharacters();
        expect(state.lines).toEqual(['']);
        expect(state.cursorCol).toBe(0);
      });

      it('delete at start of image path removes entire path', async () => {
        const imagePath = '@test.png';
        const stateWithImage = createStateWithTransformations({
          lines: [imagePath],
          cursorRow: 0,
          cursorCol: 0, // cursor at start（カーソルは先頭。）
        });
        const action: TextBufferAction = { type: 'delete' };
        const state = textBufferReducer(stateWithImage, action);
        expect(state).toHaveOnlyValidCharacters();
        expect(state.lines).toEqual(['']);
        expect(state.cursorCol).toBe(0);
      });

      it('backspace inside image path does normal deletion', async () => {
        const imagePath = '@test.png';
        const stateWithImage = createStateWithTransformations({
          lines: [imagePath],
          cursorRow: 0,
          cursorCol: 5, // cursor in middle（カーソルは途中。）
        });
        const action: TextBufferAction = { type: 'backspace' };
        const state = textBufferReducer(stateWithImage, action);
        expect(state).toHaveOnlyValidCharacters();
        // Should only delete one character
        // 削除するのは 1 文字だけ。
        expect(state.lines[0].length).toBe(imagePath.length - 1);
        expect(state.cursorCol).toBe(4);
      });

      it('backspace at end of inline image paste placeholder removes entire placeholder', async () => {
        const placeholder = '[Image #1]';
        const stateWithImage = createStateWithTransformations({
          lines: [placeholder],
          cursorRow: 0,
          cursorCol: placeholder.length,
          imagePastedContent: { 1: imagePasteContent },
        });

        const state = textBufferReducer(stateWithImage, { type: 'backspace' });

        expect(state).toHaveOnlyValidCharacters();
        expect(state.lines).toEqual(['']);
        expect(state.cursorCol).toBe(0);
        expect(state.imagePastedContent[1]).toBeUndefined();
      });

      it('delete at start of inline image paste placeholder removes entire placeholder', async () => {
        const placeholder = '[Image #1]';
        const stateWithImage = createStateWithTransformations({
          lines: [placeholder],
          cursorRow: 0,
          cursorCol: 0,
          imagePastedContent: { 1: imagePasteContent },
        });

        const state = textBufferReducer(stateWithImage, { type: 'delete' });

        expect(state).toHaveOnlyValidCharacters();
        expect(state.lines).toEqual(['']);
        expect(state.cursorCol).toBe(0);
        expect(state.imagePastedContent[1]).toBeUndefined();
      });
    });

    describe('undo behavior', () => {
      it('undo after placeholder deletion restores everything', async () => {
        const placeholder = '[Pasted Text: 6 lines]';
        const pasteContent = 'line1\nline2\nline3\nline4\nline5\nline6';
        const stateWithPlaceholder = createStateWithTransformations({
          lines: [placeholder],
          cursorRow: 0,
          cursorCol: placeholder.length,
          pastedContent: { [placeholder]: pasteContent },
        });

        // Delete the placeholder
        // プレースホルダーを削除する。
        const deleteAction: TextBufferAction = { type: 'backspace' };
        const stateAfterDelete = textBufferReducer(
          stateWithPlaceholder,
          deleteAction,
        );
        expect(stateAfterDelete.lines).toEqual(['']);
        expect(stateAfterDelete.pastedContent[placeholder]).toBeUndefined();

        // Undo should restore
        // 元に戻す操作で復元されること。
        const undoAction: TextBufferAction = { type: 'undo' };
        const stateAfterUndo = textBufferReducer(stateAfterDelete, undoAction);
        expect(stateAfterUndo).toHaveOnlyValidCharacters();
        expect(stateAfterUndo.lines).toEqual([placeholder]);
        expect(stateAfterUndo.pastedContent[placeholder]).toBe(pasteContent);
      });
    });
  });

  describe('undo/redo actions', () => {
    it('should undo and redo a change', async () => {
      // 1. Insert text
      // ① テキストを挿入する。
      const insertAction: TextBufferAction = {
        type: 'insert',
        payload: 'test',
      };
      const stateAfterInsert = textBufferReducer(initialState, insertAction);
      expect(stateAfterInsert).toHaveOnlyValidCharacters();
      expect(stateAfterInsert.lines).toEqual(['test']);
      expect(stateAfterInsert.undoStack.length).toBe(1);

      // 2. Undo
      // ② 元に戻す。
      const undoAction: TextBufferAction = { type: 'undo' };
      const stateAfterUndo = textBufferReducer(stateAfterInsert, undoAction);
      expect(stateAfterUndo).toHaveOnlyValidCharacters();
      expect(stateAfterUndo.lines).toEqual(['']);
      expect(stateAfterUndo.undoStack.length).toBe(0);
      expect(stateAfterUndo.redoStack.length).toBe(1);

      // 3. Redo
      // ③ やり直す。
      const redoAction: TextBufferAction = { type: 'redo' };
      const stateAfterRedo = textBufferReducer(stateAfterUndo, redoAction);
      expect(stateAfterRedo).toHaveOnlyValidCharacters();
      expect(stateAfterRedo.lines).toEqual(['test']);
      expect(stateAfterRedo.undoStack.length).toBe(1);
      expect(stateAfterRedo.redoStack.length).toBe(0);
    });
  });

  describe('create_undo_snapshot action', () => {
    it('should create a snapshot without changing state', async () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello'],
        cursorRow: 0,
        cursorCol: 5,
      };
      const action: TextBufferAction = { type: 'create_undo_snapshot' };
      const state = textBufferReducer(stateWithText, action);
      expect(state).toHaveOnlyValidCharacters();

      expect(state.lines).toEqual(['hello']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(5);
      expect(state.undoStack.length).toBe(1);
      expect(state.undoStack[0].lines).toEqual(['hello']);
      expect(state.undoStack[0].cursorRow).toBe(0);
      expect(state.undoStack[0].cursorCol).toBe(5);
    });
  });

  describe('delete_word_left action', () => {
    const createSingleLineState = (
      text: string,
      col: number,
    ): TextBufferState => ({
      ...initialState,
      lines: [text],
      cursorRow: 0,
      cursorCol: col,
    });

    it.each([
      {
        input: 'hello world',
        cursorCol: 11,
        expectedLines: ['hello '],
        expectedCol: 6,
        desc: 'simple word',
      },
      {
        input: 'path/to/file',
        cursorCol: 12,
        expectedLines: ['path/to/'],
        expectedCol: 8,
        desc: 'path segment',
      },
      {
        input: 'variable_name',
        cursorCol: 13,
        expectedLines: ['variable_'],
        expectedCol: 9,
        desc: 'variable_name parts',
      },
    ])(
      'should delete $desc',
      ({ input, cursorCol, expectedLines, expectedCol }) => {
        const state = textBufferReducer(
          createSingleLineState(input, cursorCol),
          { type: 'delete_word_left' },
        );
        expect(state.lines).toEqual(expectedLines);
        expect(state.cursorCol).toBe(expectedCol);
      },
    );

    it('should act like backspace at the beginning of a line', async () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello', 'world'],
        cursorRow: 1,
        cursorCol: 0,
      };
      const state = textBufferReducer(stateWithText, {
        type: 'delete_word_left',
      });
      expect(state.lines).toEqual(['helloworld']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(5);
    });
  });

  describe('delete_word_right action', () => {
    const createSingleLineState = (
      text: string,
      col: number,
    ): TextBufferState => ({
      ...initialState,
      lines: [text],
      cursorRow: 0,
      cursorCol: col,
    });

    it.each([
      {
        input: 'hello world',
        cursorCol: 0,
        expectedLines: ['world'],
        expectedCol: 0,
        desc: 'simple word',
      },
      {
        input: 'variable_name',
        cursorCol: 0,
        expectedLines: ['_name'],
        expectedCol: 0,
        desc: 'variable_name parts',
      },
    ])(
      'should delete $desc',
      ({ input, cursorCol, expectedLines, expectedCol }) => {
        const state = textBufferReducer(
          createSingleLineState(input, cursorCol),
          { type: 'delete_word_right' },
        );
        expect(state.lines).toEqual(expectedLines);
        expect(state.cursorCol).toBe(expectedCol);
      },
    );

    it('should delete path segments progressively', async () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['path/to/file'],
        cursorRow: 0,
        cursorCol: 0,
      };
      let state = textBufferReducer(stateWithText, {
        type: 'delete_word_right',
      });
      expect(state.lines).toEqual(['/to/file']);
      state = textBufferReducer(state, { type: 'delete_word_right' });
      expect(state.lines).toEqual(['to/file']);
    });

    it('should act like delete at the end of a line', async () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello', 'world'],
        cursorRow: 0,
        cursorCol: 5,
      };
      const state = textBufferReducer(stateWithText, {
        type: 'delete_word_right',
      });
      expect(state.lines).toEqual(['helloworld']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(5);
    });
  });

  describe('kill_line_left action', () => {
    it('should clean up pastedContent when deleting a placeholder line-left', async () => {
      const placeholder = '[Pasted Text: 6 lines]';
      const stateWithPlaceholder = createStateWithTransformations({
        lines: [placeholder],
        cursorRow: 0,
        cursorCol: cpLen(placeholder),
        pastedContent: {
          [placeholder]: 'line1\nline2\nline3\nline4\nline5\nline6',
        },
      });

      const state = textBufferReducer(stateWithPlaceholder, {
        type: 'kill_line_left',
      });

      expect(state.lines).toEqual(['']);
      expect(state.cursorCol).toBe(0);
      expect(Object.keys(state.pastedContent)).toHaveLength(0);
    });
  });

  describe('kill_line_right action', () => {
    it('should reset preferredCol when deleting to end of line', async () => {
      const stateWithText: TextBufferState = {
        ...initialState,
        lines: ['hello world'],
        cursorRow: 0,
        cursorCol: 5,
        preferredCol: 9,
      };

      const state = textBufferReducer(stateWithText, {
        type: 'kill_line_right',
      });

      expect(state.lines).toEqual(['hello']);
      expect(state.preferredCol).toBe(null);
    });
  });

  // Shared behavior contract for ctrl+k / ctrl+u / ctrl+w on a single line.
  // The same table drives the Settings inline value editor tests
  // (useInlineEditBuffer.test.ts) so the two engines cannot drift.
  // 単一行での Ctrl+K、Ctrl+U、Ctrl+W の振る舞いを共通に定める。
  // 設定のインライン値エディターのテスト（useInlineEditBuffer.test.ts）も同じ表を使い、二つの実装が食い違わないようにする。
  describe('kill / word-delete shortcuts (shared fixture)', () => {
    for (const c of KILL_LINE_CASES) {
      const base = (): TextBufferState => ({
        ...initialState,
        lines: [c.text],
        cursorRow: 0,
        cursorCol: c.cursor,
      });

      it(`ctrl+k (${c.name})`, () => {
        const state = textBufferReducer(base(), { type: 'kill_line_right' });
        expect(state.lines).toEqual([c.killRight.text]);
        expect(state.cursorCol).toBe(c.killRight.cursor);
      });

      it(`ctrl+u (${c.name})`, () => {
        const state = textBufferReducer(base(), { type: 'kill_line_left' });
        expect(state.lines).toEqual([c.killLeft.text]);
        expect(state.cursorCol).toBe(c.killLeft.cursor);
      });

      it(`ctrl+w (${c.name})`, () => {
        const state = textBufferReducer(base(), { type: 'delete_word_left' });
        expect(state.lines).toEqual([c.wordLeft.text]);
        expect(state.cursorCol).toBe(c.wordLeft.cursor);
      });
    }
  });

  // Regression for the no-op → pushUndo → redo-wipe bug: a kill/word-delete that
  // changes nothing must not push an undo snapshot nor clear the redo stack.
  // 何も変わらない操作で pushUndo に進み、やり直し履歴が消える不具合の回帰テスト。
  // 行や単語の削除で変更がなければ、取り消し用のスナップショットを追加せず、やり直しスタックも消去しない。
  describe('kill / word-delete no-op does not touch undo/redo', () => {
    const withHistory = (partial: Partial<TextBufferState>): TextBufferState => ({
      ...initialState,
      undoStack: [
        {
          lines: ['prior'],
          cursorRow: 0,
          cursorCol: 0,
          pastedContent: {},
          expandedPaste: null,
          imagePastedContent: {},
          nextImagePasteId: 0,
        },
      ],
      redoStack: [
        {
          lines: ['redoable'],
          cursorRow: 0,
          cursorCol: 0,
          pastedContent: {},
          expandedPaste: null,
          imagePastedContent: {},
          nextImagePasteId: 0,
        },
      ],
      ...partial,
    });

    it('kill_line_right at end of buffer preserves redo stack', () => {
      const before = withHistory({ lines: ['hello'], cursorCol: 5 });
      const after = textBufferReducer(before, { type: 'kill_line_right' });
      expect(after.lines).toEqual(['hello']);
      expect(after.redoStack).toEqual(before.redoStack);
      expect(after.undoStack).toEqual(before.undoStack);
    });

    it('kill_line_left at column 0 preserves redo stack', () => {
      const before = withHistory({ lines: ['hello'], cursorCol: 0 });
      const after = textBufferReducer(before, { type: 'kill_line_left' });
      expect(after.lines).toEqual(['hello']);
      expect(after.redoStack).toEqual(before.redoStack);
      expect(after.undoStack).toEqual(before.undoStack);
    });

    it('delete_word_left at start of buffer preserves redo stack', () => {
      const before = withHistory({ lines: ['hello'], cursorCol: 0 });
      const after = textBufferReducer(before, { type: 'delete_word_left' });
      expect(after.lines).toEqual(['hello']);
      expect(after.redoStack).toEqual(before.redoStack);
      expect(after.undoStack).toEqual(before.undoStack);
    });
  });

  describe('toggle_paste_expansion action', () => {
    const placeholder = '[Pasted Text: 6 lines]';
    const content = 'line1\nline2\nline3\nline4\nline5\nline6';

    it('should expand a placeholder correctly', async () => {
      const stateWithPlaceholder = createStateWithTransformations({
        lines: ['prefix ' + placeholder + ' suffix'],
        cursorRow: 0,
        cursorCol: 0,
        pastedContent: { [placeholder]: content },
      });

      const action: TextBufferAction = {
        type: 'toggle_paste_expansion',
        payload: { id: placeholder, row: 0, col: 7 },
      };

      const state = textBufferReducer(stateWithPlaceholder, action);

      expect(state.lines).toEqual([
        'prefix line1',
        'line2',
        'line3',
        'line4',
        'line5',
        'line6 suffix',
      ]);
      expect(state.expandedPaste?.id).toBe(placeholder);
      const info = state.expandedPaste;
      expect(info).toEqual({
        id: placeholder,
        startLine: 0,
        lineCount: 6,
        prefix: 'prefix ',
        suffix: ' suffix',
      });
      // Cursor should be at the end of expanded content (before suffix)
      // カーソルは展開した内容の末尾（後続部分の直前）にあること。
      expect(state.cursorRow).toBe(5);
      expect(state.cursorCol).toBe(5); // length of 'line6'（「line6」の長さ。）
    });

    it('should collapse an expanded placeholder correctly', async () => {
      const expandedState = createStateWithTransformations({
        lines: [
          'prefix line1',
          'line2',
          'line3',
          'line4',
          'line5',
          'line6 suffix',
        ],
        cursorRow: 5,
        cursorCol: 5,
        pastedContent: { [placeholder]: content },
        expandedPaste: {
          id: placeholder,
          startLine: 0,
          lineCount: 6,
          prefix: 'prefix ',
          suffix: ' suffix',
        },
      });

      const action: TextBufferAction = {
        type: 'toggle_paste_expansion',
        payload: { id: placeholder, row: 0, col: 7 },
      };

      const state = textBufferReducer(expandedState, action);

      expect(state.lines).toEqual(['prefix ' + placeholder + ' suffix']);
      expect(state.expandedPaste).toBeNull();
      // Cursor should be at the end of the collapsed placeholder
      // カーソルは折りたたんだプレースホルダーの末尾にあること。
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(('prefix ' + placeholder).length);
    });

    it('should expand single-line content correctly', async () => {
      const singleLinePlaceholder = '[Pasted Text: 10 chars]';
      const singleLineContent = 'some text';
      const stateWithPlaceholder = createStateWithTransformations({
        lines: [singleLinePlaceholder],
        cursorRow: 0,
        cursorCol: 0,
        pastedContent: { [singleLinePlaceholder]: singleLineContent },
      });

      const state = textBufferReducer(stateWithPlaceholder, {
        type: 'toggle_paste_expansion',
        payload: { id: singleLinePlaceholder, row: 0, col: 0 },
      });

      expect(state.lines).toEqual(['some text']);
      expect(state.cursorRow).toBe(0);
      expect(state.cursorCol).toBe(9);
    });

    it('should return current state if placeholder ID not found in pastedContent', async () => {
      const action: TextBufferAction = {
        type: 'toggle_paste_expansion',
        payload: { id: 'unknown', row: 0, col: 0 },
      };
      const state = textBufferReducer(initialState, action);
      expect(state).toBe(initialState);
    });

    it('should preserve expandedPaste when lines change from edits outside the region', async () => {
      // Start with an expanded paste at line 0 (3 lines long)
      // 行 0 で貼り付け内容を 3 行に展開した状態から始める。
      const placeholder = '[Pasted Text: 3 lines]';
      const expandedState = createStateWithTransformations({
        lines: ['line1', 'line2', 'line3', 'suffix'],
        cursorRow: 3,
        cursorCol: 0,
        pastedContent: { [placeholder]: 'line1\nline2\nline3' },
        expandedPaste: {
          id: placeholder,
          startLine: 0,
          lineCount: 3,
          prefix: '',
          suffix: '',
        },
      });

      expect(expandedState.expandedPaste).not.toBeNull();

      // Insert a newline at the end - this changes lines but is OUTSIDE the expanded region
      // 末尾に改行を挿入する。
      // 行は変わるが、編集位置は展開範囲の外にある。
      const stateAfterInsert = textBufferReducer(expandedState, {
        type: 'insert',
        payload: '\n',
      });

      // Lines changed, but expandedPaste should be PRESERVED and optionally shifted (no shift here since edit is after)
      // 行が変わっても expandedPaste は保持し、必要に応じて位置をずらす。
      // ここでは編集位置が範囲の後なので移動は不要。
      expect(stateAfterInsert.expandedPaste).not.toBeNull();
      expect(stateAfterInsert.expandedPaste?.id).toBe(placeholder);
    });
  });
});

const getBufferState = (result: { current: TextBuffer }) => {
  expect(result.current).toHaveOnlyValidCharacters();
  return {
    text: result.current.text,
    lines: [...result.current.lines], // Clone for safety（念のためコピーを作る。）
    cursor: [...result.current.cursor] as [number, number],
    allVisualLines: [...result.current.allVisualLines],
    viewportVisualLines: [...result.current.viewportVisualLines],
    visualCursor: [...result.current.visualCursor] as [number, number],
    visualScrollRow: result.current.visualScrollRow,
    preferredCol: result.current.preferredCol,
  };
};

describe('useTextBuffer', () => {
  let viewport: Viewport;

  beforeEach(() => {
    viewport = { width: 10, height: 3 }; // Default viewport for tests（テストで使用する既定の表示領域。）
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('round-trips external editor text in a product-specific temporary directory', async () => {
    const openEditor = vi
      .spyOn(editorUtils, 'openFileInEditor')
      .mockImplementationOnce(async (filePath) => {
        fs.writeFileSync(filePath, 'edited\r\n', 'utf8');
      });
    const { result } = await renderHook(() =>
      useTextBuffer({ initialText: 'original', viewport }),
    );

    await act(async () => {
      await result.current.openInExternalEditor();
    });

    const editorPath = openEditor.mock.lastCall?.[0] ?? '';
    const slug = process.env['BRAND_CLI_SLUG'] || 'qwen-code';
    expect(path.dirname(editorPath)).toContain(`${path.sep}${slug}-edit-`);
    expect(result.current.text).toBe('edited');
    expect(fs.existsSync(path.dirname(editorPath))).toBe(false);
  });

  // Confirms ctrl+k / ctrl+u route through keyMatchers to the buffer's kill
  // primitives — i.e. the new handleInput branches, not just the reducer.
  // Ctrl+K と Ctrl+U が keyMatchers を経由してバッファの削除処理を呼ぶことを確認する。
  // リデューサーだけでなく、handleInput の新しい分岐も検証する。
  describe('handleInput routing for kill shortcuts', () => {
    const ctrlKey = (name: string, sequence: string): Key => ({
      name,
      shift: false,
      alt: false,
      ctrl: true,
      cmd: false,
      insertable: false,
      sequence,
    });

    it('ctrl+k deletes from cursor to end of line', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'hello world',
          initialCursorOffset: 5,
          viewport,
        }),
      );
      await act(async () => {
        result.current.handleInput(ctrlKey('k', '\x0b'));
      });
      expect(getBufferState(result).text).toBe('hello');
    });

    it('ctrl+u deletes from start of line to cursor', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'hello world',
          initialCursorOffset: 6,
          viewport,
        }),
      );
      await act(async () => {
        result.current.handleInput(ctrlKey('u', '\x15'));
      });
      expect(getBufferState(result).text).toBe('world');
    });
  });

  describe('Initialization', () => {
    it('should initialize with empty text and cursor at (0,0) by default', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const state = getBufferState(result);
      expect(state.text).toBe('');
      expect(state.lines).toEqual(['']);
      expect(state.cursor).toEqual([0, 0]);
      expect(state.allVisualLines).toEqual(['']);
      expect(state.viewportVisualLines).toEqual(['']);
      expect(state.visualCursor).toEqual([0, 0]);
      expect(state.visualScrollRow).toBe(0);
    });

    it('reserves image ids synchronously before reducer state is published', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));

      const first = result.current.reserveImagePasteIds(1);
      const second = result.current.reserveImagePasteIds(2);

      expect(first).toEqual([0]);
      expect(second).toEqual([1, 2]);
    });

    it('advances reservations immediately for a preassigned image id', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));

      act(() => {
        result.current.addImagePaste(4, {
          id: 4,
          type: 'image',
          content: '',
        });
      });

      expect(result.current.reserveImagePasteIds(1)).toEqual([5]);
    });

    it('should initialize with provided initialText', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
        }),
      );
      const state = getBufferState(result);
      expect(state.text).toBe('hello');
      expect(state.lines).toEqual(['hello']);
      expect(state.cursor).toEqual([0, 0]); // Default cursor if offset not given（オフセットを指定しない場合の既定のカーソル。）
      expect(state.allVisualLines).toEqual(['hello']);
      expect(state.viewportVisualLines).toEqual(['hello']);
      expect(state.visualCursor).toEqual([0, 0]);
    });

    it('should initialize with initialText and initialCursorOffset', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'hello\nworld',
          initialCursorOffset: 7, // Should be at 'o' in 'world'（「world」の「o」の位置にあること。）
          viewport,
        }),
      );
      const state = getBufferState(result);
      expect(state.text).toBe('hello\nworld');
      expect(state.lines).toEqual(['hello', 'world']);
      expect(state.cursor).toEqual([1, 1]); // Logical cursor at 'o' in "world"（論理カーソルは「world」の「o」の位置。）
      expect(state.allVisualLines).toEqual(['hello', 'world']);
      expect(state.viewportVisualLines).toEqual(['hello', 'world']);
      expect(state.visualCursor[0]).toBe(1); // On the second visual line（折り返し後の 2 行目。）
      expect(state.visualCursor[1]).toBe(1); // At 'o' in "world"（「world」の「o」の位置。）
    });

    it('should wrap visual lines', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'The quick brown fox jumps over the lazy dog.',
          initialCursorOffset: 2, // After '好'（「好」の直後。）
          viewport: { width: 15, height: 4 },
        }),
      );
      const state = getBufferState(result);
      expect(state.allVisualLines).toEqual([
        'The quick',
        'brown fox',
        'jumps over the',
        'lazy dog.',
      ]);
    });

    it('should wrap visual lines with multiple spaces', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'The  quick  brown fox    jumps over the lazy dog.',
          viewport: { width: 15, height: 4 },
        }),
      );
      const state = getBufferState(result);
      // Including multiple spaces at the end of the lines like this is
      // consistent with Google docs behavior and makes it intuitive to edit
      // the spaces as needed.
      // このように行末に複数の空白を残すのは Google ドキュメントの動作と同じで、必要なときに空白を直感的に編集できる。
      expect(state.allVisualLines).toEqual([
        'The  quick ',
        'brown fox   ',
        'jumps over the',
        'lazy dog.',
      ]);
    });

    it('should wrap visual lines even without spaces', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: '123456789012345ABCDEFG', // 4 chars, 12 bytes（4 文字で 12 バイト。）
          viewport: { width: 15, height: 2 },
        }),
      );
      const state = getBufferState(result);
      // Including multiple spaces at the end of the lines like this is
      // consistent with Google docs behavior and makes it intuitive to edit
      // the spaces as needed.
      // このように行末に複数の空白を残すのは Google ドキュメントの動作と同じで、必要なときに空白を直感的に編集できる。
      expect(state.allVisualLines).toEqual(['123456789012345', 'ABCDEFG']);
    });

    it('should initialize with multi-byte unicode characters and correct cursor offset', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: '你好世界', // 4 chars, 12 bytes（4 文字で 12 バイト。）
          initialCursorOffset: 2, // After '好'（「好」の直後。）
          viewport: { width: 5, height: 2 },
        }),
      );
      const state = getBufferState(result);
      expect(state.text).toBe('你好世界');
      expect(state.lines).toEqual(['你好世界']);
      expect(state.cursor).toEqual([0, 2]);
      // Visual: "你好" (width 4), "世"界" (width 4) with viewport width 5
      // 表示領域の幅が 5 の場合、「你好」と「世界」は表示幅がそれぞれ 4。
      expect(state.allVisualLines).toEqual(['你好', '世界']);
      expect(state.visualCursor).toEqual([1, 0]);
    });
  });

  describe('Basic Editing', () => {
    it('insert: should insert a character and update cursor', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      act(() => result.current.insert('a'));
      let state = getBufferState(result);
      expect(state.text).toBe('a');
      expect(state.cursor).toEqual([0, 1]);
      expect(state.visualCursor).toEqual([0, 1]);

      act(() => result.current.insert('b'));
      state = getBufferState(result);
      expect(state.text).toBe('ab');
      expect(state.cursor).toEqual([0, 2]);
      expect(state.visualCursor).toEqual([0, 2]);
    });

    it('insert: should insert text in the middle of a line', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'abc',
          viewport,
        }),
      );
      act(() => result.current.move('right'));
      act(() => result.current.insert('-NEW-'));
      const state = getBufferState(result);
      expect(state.text).toBe('a-NEW-bc');
      expect(state.cursor).toEqual([0, 6]);
    });

    it('insert: should use placeholder for large text paste', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const largeText = '1\n2\n3\n4\n5\n6';
      act(() => result.current.insert(largeText, { paste: true }));
      const state = getBufferState(result);
      expect(state.text).toBe('[Pasted Text: 6 lines]');
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );
    });

    it('insert: should NOT use placeholder for large text if NOT a paste', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const largeText = '1\n2\n3\n4\n5\n6';
      act(() => result.current.insert(largeText, { paste: false }));
      const state = getBufferState(result);
      expect(state.text).toBe(largeText);
    });

    it('insert: should clean up pastedContent when placeholder is deleted', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const largeText = '1\n2\n3\n4\n5\n6';
      act(() => result.current.insert(largeText, { paste: true }));
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );

      // Delete the placeholder using setText
      // setText を使ってプレースホルダーを削除する。
      act(() => result.current.setText(''));
      expect(Object.keys(result.current.pastedContent)).toHaveLength(0);
    });

    it('insert: should clean up pastedContent when placeholder is removed via atomic backspace', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const largeText = '1\n2\n3\n4\n5\n6';
      act(() => result.current.insert(largeText, { paste: true }));
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );

      // Single backspace at end of placeholder removes entire placeholder
      // プレースホルダーの末尾で Backspace を 1 回押すと、全体が削除される。
      act(() => {
        result.current.backspace();
      });

      expect(getBufferState(result).text).toBe('');
      // pastedContent is cleaned up when placeholder is deleted atomically
      // プレースホルダーを一括削除すると pastedContent も消去される。
      expect(Object.keys(result.current.pastedContent)).toHaveLength(0);
    });

    it('deleteWordLeft: should clean up pastedContent and avoid #2 suffix on repaste', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const largeText = '1\n2\n3\n4\n5\n6';

      act(() => result.current.insert(largeText, { paste: true }));
      expect(getBufferState(result).text).toBe('[Pasted Text: 6 lines]');
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );

      act(() => {
        for (let i = 0; i < 12; i++) {
          result.current.deleteWordLeft();
        }
      });
      expect(getBufferState(result).text).toBe('');
      expect(Object.keys(result.current.pastedContent)).toHaveLength(0);

      act(() => result.current.insert(largeText, { paste: true }));
      expect(getBufferState(result).text).toBe('[Pasted Text: 6 lines]');
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );
    });

    it('deleteWordRight: should clean up pastedContent and avoid #2 suffix on repaste', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const largeText = '1\n2\n3\n4\n5\n6';

      act(() => result.current.insert(largeText, { paste: true }));
      expect(getBufferState(result).text).toBe('[Pasted Text: 6 lines]');
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );

      act(() => result.current.move('home'));
      act(() => {
        for (let i = 0; i < 12; i++) {
          result.current.deleteWordRight();
        }
      });
      expect(getBufferState(result).text).not.toContain(
        '[Pasted Text: 6 lines]',
      );
      expect(Object.keys(result.current.pastedContent)).toHaveLength(0);

      act(() => result.current.insert(largeText, { paste: true }));
      expect(getBufferState(result).text).toContain('[Pasted Text: 6 lines]');
      expect(getBufferState(result).text).not.toContain('#2');
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );
    });

    it('killLineLeft: should clean up pastedContent and avoid #2 suffix on repaste', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const largeText = '1\n2\n3\n4\n5\n6';

      act(() => result.current.insert(largeText, { paste: true }));
      expect(getBufferState(result).text).toBe('[Pasted Text: 6 lines]');
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );

      act(() => result.current.killLineLeft());
      expect(getBufferState(result).text).toBe('');
      expect(Object.keys(result.current.pastedContent)).toHaveLength(0);

      act(() => result.current.insert(largeText, { paste: true }));
      expect(getBufferState(result).text).toBe('[Pasted Text: 6 lines]');
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );
    });

    it('killLineRight: should clean up pastedContent and avoid #2 suffix on repaste', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const largeText = '1\n2\n3\n4\n5\n6';

      act(() => result.current.insert(largeText, { paste: true }));
      expect(getBufferState(result).text).toBe('[Pasted Text: 6 lines]');
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );

      act(() => {
        for (let i = 0; i < 40; i++) {
          result.current.move('left');
        }
      });
      act(() => result.current.killLineRight());
      expect(getBufferState(result).text).toBe('');
      expect(Object.keys(result.current.pastedContent)).toHaveLength(0);

      act(() => result.current.insert(largeText, { paste: true }));
      expect(getBufferState(result).text).toBe('[Pasted Text: 6 lines]');
      expect(result.current.pastedContent['[Pasted Text: 6 lines]']).toBe(
        largeText,
      );
    });

    it('newline: should create a new line and move cursor', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'ab',
          viewport,
        }),
      );
      act(() => result.current.move('end')); // cursor at [0,2] （カーソルの位置は [0,2]。）
      act(() => result.current.newline());
      const state = getBufferState(result);
      expect(state.text).toBe('ab\n');
      expect(state.lines).toEqual(['ab', '']);
      expect(state.cursor).toEqual([1, 0]);
      expect(state.allVisualLines).toEqual(['ab', '']);
      expect(state.viewportVisualLines).toEqual(['ab', '']); // viewport height 3（表示領域の高さは 3。）
      expect(state.visualCursor).toEqual([1, 0]); // On the new visual line（新しい表示行にある。）
    });

    it('backspace: should delete char to the left or merge lines', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'a\nb',
          viewport,
        }),
      );
      act(() => {
        result.current.move('down');
      });
      act(() => {
        result.current.move('end'); // cursor to [1,1] (end of 'b')（カーソルを [1,1]（「b」の末尾）に移す。）
      });
      act(() => result.current.backspace()); // delete 'b'（「b」を削除する。）
      let state = getBufferState(result);
      expect(state.text).toBe('a\n');
      expect(state.cursor).toEqual([1, 0]);

      act(() => result.current.backspace()); // merge lines（行を結合する。）
      state = getBufferState(result);
      expect(state.text).toBe('a');
      expect(state.cursor).toEqual([0, 1]); // cursor after 'a'（カーソルは「a」の直後。）
      expect(state.allVisualLines).toEqual(['a']);
      expect(state.viewportVisualLines).toEqual(['a']);
      expect(state.visualCursor).toEqual([0, 1]);
    });

    it('del: should delete char to the right or merge lines', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'a\nb',
          viewport,
        }),
      );
      // cursor at [0,0]
      // カーソルは [0,0]。
      act(() => result.current.del()); // delete 'a'（「a」を削除する。）
      let state = getBufferState(result);
      expect(state.text).toBe('\nb');
      expect(state.cursor).toEqual([0, 0]);

      act(() => result.current.del()); // merge lines (deletes newline)（改行を削除して行を結合する。）
      state = getBufferState(result);
      expect(state.text).toBe('b');
      expect(state.cursor).toEqual([0, 0]);
      expect(state.allVisualLines).toEqual(['b']);
      expect(state.viewportVisualLines).toEqual(['b']);
      expect(state.visualCursor).toEqual([0, 0]);
    });
  });

  describe('Drag and Drop File Paths', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-cli-test-'));
    });

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    /**
     * Pastes `text` and waits for it to land in the buffer.
     *
     * The @-mention rewrite has to stat the dropped paths, and that probe is
     * asynchronous on purpose: a synchronous stat on a slow or unresponsive
     * network mount blocks the Node event loop and freezes the whole TUI.
     */
    // text を貼り付け、バッファに反映されるまで待つ。
    // @ メンションへの書き換えはドロップされたパスの stat を取り、その照会は意図的に非同期で行う。
    // 遅いネットワークマウントや応答しないマウントで同期的に stat を実行すると、Node のイベントループをブロックし、TUI 全体が応答しなくなる。
    const insertPasteAndSettle = async (
      result: { current: TextBuffer },
      text: string,
    ) => {
      await act(async () => {
        result.current.insert(text, { paste: true });
        for (let i = 0; i < 200 && result.current.text.length === 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      });
    };

    it('should prepend @ to a valid file path on insert', async () => {
      const filePath = path.join(tempDir, 'file.txt');
      fs.writeFileSync(filePath, '');

      const { result } = await renderHook(() =>
        useTextBuffer({ viewport, escapePastedPaths: true }),
      );
      await insertPasteAndSettle(result, filePath);
      expect(getBufferState(result).text).toBe(`@${escapePath(filePath)} `);
    });

    it('should defer the path probe instead of blocking the paste', async () => {
      const filePath = path.join(tempDir, 'file.txt');
      fs.writeFileSync(filePath, '');

      const { result } = await renderHook(() =>
        useTextBuffer({ viewport, escapePastedPaths: true }),
      );

      // Returning without having inserted anything proves the stat did not run
      // inline. A synchronous probe here would block the event loop for as long
      // as the mount takes to answer, freezing the whole TUI.
      // 何も挿入しないうちに制御が戻ることから、stat が同期的には走らなかったと分かる。
      // 同期照会ならマウントが応答するまでイベントループをブロックし、TUI 全体が応答しなくなる。
      act(() => result.current.insert(filePath, { paste: true }));
      expect(getBufferState(result).text).toBe('');

      await act(async () => {
        for (let i = 0; i < 200 && result.current.text.length === 0; i++) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      });
      expect(getBufferState(result).text).toBe(`@${escapePath(filePath)} `);
    });

    it('should not prepend @ to an invalid file path on insert', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const notAPath = path.join(tempDir, 'non_existent.txt');
      await insertPasteAndSettle(result, notAPath);
      expect(getBufferState(result).text).toBe(notAPath);
    });

    it('should handle quoted paths', async () => {
      const filePath = path.join(tempDir, 'file.txt');
      fs.writeFileSync(filePath, '');

      const { result } = await renderHook(() =>
        useTextBuffer({ viewport, escapePastedPaths: true }),
      );
      const quotedPath = `'${filePath}'`;
      await insertPasteAndSettle(result, quotedPath);
      expect(getBufferState(result).text).toBe(`@${escapePath(filePath)} `);
    });

    it('should not prepend @ to short text that is not a path', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({ viewport, escapePastedPaths: true }),
      );
      const shortText = 'ab';
      await insertPasteAndSettle(result, shortText);
      expect(getBufferState(result).text).toBe(shortText);
    });

    it('should prepend @ to multiple valid file paths on insert', async () => {
      const file1 = path.join(tempDir, 'file1.txt');
      const file2 = path.join(tempDir, 'file2.txt');
      fs.writeFileSync(file1, '');
      fs.writeFileSync(file2, '');

      const { result } = await renderHook(() =>
        useTextBuffer({ viewport, escapePastedPaths: true }),
      );
      const filePaths = `${escapePath(file1)} ${escapePath(file2)}`;
      await insertPasteAndSettle(result, filePaths);
      expect(getBufferState(result).text).toBe(
        `@${escapePath(file1)} @${escapePath(file2)} `,
      );
    });

    it('should handle multiple paths with escaped spaces', async () => {
      const file1 = path.join(tempDir, 'my file.txt');
      const file2 = path.join(tempDir, 'other.txt');
      fs.writeFileSync(file1, '');
      fs.writeFileSync(file2, '');

      const { result } = await renderHook(() =>
        useTextBuffer({ viewport, escapePastedPaths: true }),
      );

      const filePaths = `${escapePath(file1)} ${escapePath(file2)}`;

      await insertPasteAndSettle(result, filePaths);
      expect(getBufferState(result).text).toBe(
        `@${escapePath(file1)} @${escapePath(file2)} `,
      );
    });

    it('should not prepend @ unless all paths are valid', async () => {
      const validFile = path.join(tempDir, 'valid.txt');
      const invalidFile = path.join(tempDir, 'invalid.jpg');
      fs.writeFileSync(validFile, '');
      // Do not create invalidFile
      // invalidFile は作成しない。

      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,
          escapePastedPaths: true,
        }),
      );
      const filePaths = `${validFile} ${invalidFile}`;
      await insertPasteAndSettle(result, filePaths);
      expect(getBufferState(result).text).toBe(`${validFile} ${invalidFile}`);
    });
  });

  describe('Shell Mode Behavior', () => {
    it('should not prepend @ to valid file paths when shellModeActive is true', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,
          escapePastedPaths: true,
          shellModeActive: true,
        }),
      );
      const filePath = '/path/to/a/valid/file.txt';
      act(() => result.current.insert(filePath, { paste: true }));
      expect(getBufferState(result).text).toBe(filePath); // No @ prefix（先頭に @ は付かない。）
    });

    it('should not prepend @ to quoted paths when shellModeActive is true', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,
          escapePastedPaths: true,
          shellModeActive: true,
        }),
      );
      const quotedFilePath = "'/path/to/a/valid/file.txt'";
      act(() => result.current.insert(quotedFilePath, { paste: true }));
      expect(getBufferState(result).text).toBe(quotedFilePath); // No @ prefix, keeps quotes（先頭に @ は付かず、引用符は残る。）
    });

    it('should behave normally with invalid paths when shellModeActive is true', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,

          shellModeActive: true,
        }),
      );
      const notAPath = 'this is just some text';
      act(() => result.current.insert(notAPath, { paste: true }));
      expect(getBufferState(result).text).toBe(notAPath);
    });

    it('should behave normally with short text when shellModeActive is true', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,
          escapePastedPaths: true,
          shellModeActive: true,
        }),
      );
      const shortText = 'ls';
      act(() => result.current.insert(shortText, { paste: true }));
      expect(getBufferState(result).text).toBe(shortText); // No @ prefix for short text（短いテキストの先頭には @ が付かない。）
    });
  });

  describe('Cursor Movement', () => {
    it('move: left/right should work within and across visual lines (due to wrapping)', async () => {
      // Text: "long line1next line2" (20 chars)
      // Viewport width 5. Word wrapping should produce:
      // "long " (5)
      // "line1" (5)
      // "next " (5)
      // "line2" (5)
      // 「long line1next line2」は 20 文字。
      // 幅 5 の表示領域で単語を折り返すと、「long 」「line1」「next 」「line2」の各 5 文字の行になる。
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'long line1next line2', // Corrected: was 'long line1next line2'（修正前の値は「long line1next line2」。）
          viewport: { width: 5, height: 4 },
        }),
      );
      // Initial cursor [0,0] logical, visual [0,0] ("l" of "long ")
      // カーソルの初期位置は論理・表示座標ともに [0,0]（「long 」の「l」）。

      act(() => result.current.move('right')); // visual [0,1] ("o")（表示座標 [0,1]（「o」）。）
      expect(getBufferState(result).visualCursor).toEqual([0, 1]);
      act(() => result.current.move('right')); // visual [0,2] ("n")（表示座標 [0,2]（「n」）。）
      act(() => result.current.move('right')); // visual [0,3] ("g")（表示座標 [0,3]（「g」）。）
      act(() => result.current.move('right')); // visual [0,4] (" ")（表示座標 [0,4]（空白）。）
      expect(getBufferState(result).visualCursor).toEqual([0, 4]);

      act(() => result.current.move('right')); // visual [1,0] ("l" of "line1")（表示座標 [1,0]（「line1」の「l」）。）
      expect(getBufferState(result).visualCursor).toEqual([1, 0]);
      expect(getBufferState(result).cursor).toEqual([0, 5]); // logical cursor（論理カーソル。）

      act(() => result.current.move('left')); // visual [0,4] (" " of "long ")（表示座標 [0,4]（「long 」の空白）。）
      expect(getBufferState(result).visualCursor).toEqual([0, 4]);
      expect(getBufferState(result).cursor).toEqual([0, 4]); // logical cursor（論理カーソル。）
    });

    it('move: up/down should preserve preferred visual column', async () => {
      const text = 'abcde\nxy\n12345';
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: text,
          viewport,
        }),
      );
      expect(result.current.allVisualLines).toEqual(['abcde', 'xy', '12345']);
      // Place cursor at the end of "abcde" -> logical [0,5]
      // カーソルを「abcde」の末尾に置くと、論理座標は [0,5]。
      act(() => {
        result.current.move('home'); // to [0,0]（[0,0] に移る。）
      });
      for (let i = 0; i < 5; i++) {
        act(() => {
          result.current.move('right'); // to [0,5]（[0,5] に移る。）
        });
      }
      expect(getBufferState(result).cursor).toEqual([0, 5]);
      expect(getBufferState(result).visualCursor).toEqual([0, 5]);

      // Set preferredCol by moving up then down to the same spot, then test.
      // 一度上に移動してから同じ位置に戻って preferredCol を設定し、その後に検証する。
      act(() => {
        result.current.move('down'); // to xy, logical [1,2], visual [1,2], preferredCol should be 5（xy に移動する。論理座標と表示座標はともに [1,2]、preferredCol は 5 であること。）
      });
      let state = getBufferState(result);
      expect(state.cursor).toEqual([1, 2]); // Logical cursor at end of 'xy'（論理カーソルは「xy」の末尾。）
      expect(state.visualCursor).toEqual([1, 2]); // Visual cursor at end of 'xy'（表示カーソルは「xy」の末尾。）
      expect(state.preferredCol).toBe(5);

      act(() => result.current.move('down')); // to '12345', preferredCol=5.（「12345」に移動する。preferredCol=5。）
      state = getBufferState(result);
      expect(state.cursor).toEqual([2, 5]); // Logical cursor at end of '12345'（論理カーソルは「12345」の末尾。）
      expect(state.visualCursor).toEqual([2, 5]); // Visual cursor at end of '12345'（表示カーソルは「12345」の末尾。）
      expect(state.preferredCol).toBe(5); // Preferred col is maintained（優先列の値は維持される。）

      act(() => result.current.move('left')); // preferredCol should reset（preferredCol がリセットされること。）
      state = getBufferState(result);
      expect(state.preferredCol).toBe(null);
    });

    it('move: home/end should go to visual line start/end', async () => {
      const initialText = 'line one\nsecond line';
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText,
          viewport: { width: 5, height: 5 },
        }),
      );
      expect(result.current.allVisualLines).toEqual([
        'line',
        'one',
        'secon',
        'd',
        'line',
      ]);
      // Initial cursor [0,0] (start of "line")
      // 初期のカーソルは [0,0]（「line」の先頭）。
      act(() => result.current.move('down')); // visual cursor from [0,0] to [1,0] ("o" of "one")（表示カーソルは [0,0] から [1,0]（「one」の「o」）に移る。）
      act(() => result.current.move('right')); // visual cursor to [1,1] ("n" of "one")（表示カーソルは [1,1]（「one」の「n」）に移る。）
      expect(getBufferState(result).visualCursor).toEqual([1, 1]);

      act(() => result.current.move('home')); // visual cursor to [1,0] (start of "one")（表示カーソルは [1,0]（「one」の先頭）に移る。）
      expect(getBufferState(result).visualCursor).toEqual([1, 0]);

      act(() => result.current.move('end')); // visual cursor to [1,3] (end of "one")（表示カーソルは [1,3]（「one」の末尾）に移る。）
      expect(getBufferState(result).visualCursor).toEqual([1, 3]); // "one" is 3 chars（「one」は 3 文字。）
    });
  });

  describe('Visual Layout & Viewport', () => {
    it('should wrap long lines correctly into visualLines', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'This is a very long line of text.', // 33 chars（33 文字。）
          viewport: { width: 10, height: 5 },
        }),
      );
      const state = getBufferState(result);
      // Expected visual lines with word wrapping (viewport width 10):
      // "This is a"
      // "very long"
      // "line of"
      // "text."
      // 表示領域の幅が 10 のとき、単語単位の折り返し後の表示行は順に「This is a」「very long」「line of」「text.」となる。
      expect(state.allVisualLines.length).toBe(4);
      expect(state.allVisualLines[0]).toBe('This is a');
      expect(state.allVisualLines[1]).toBe('very long');
      expect(state.allVisualLines[2]).toBe('line of');
      expect(state.allVisualLines[3]).toBe('text.');
    });

    it('should update visualScrollRow when visualCursor moves out of viewport', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'l1\nl2\nl3\nl4\nl5',
          viewport: { width: 5, height: 3 }, // Can show 3 visual lines（表示行を 3 行まで収められる。）
        }),
      );
      // Initial: l1, l2, l3 visible. visualScrollRow = 0. visualCursor = [0,0]
      // 初めは l1、l2、l3 が見え、visualScrollRow = 0、visualCursor = [0,0]。
      expect(getBufferState(result).visualScrollRow).toBe(0);
      expect(getBufferState(result).allVisualLines).toEqual([
        'l1',
        'l2',
        'l3',
        'l4',
        'l5',
      ]);
      expect(getBufferState(result).viewportVisualLines).toEqual([
        'l1',
        'l2',
        'l3',
      ]);

      act(() => result.current.move('down')); // vc=[1,0]
      act(() => result.current.move('down')); // vc=[2,0] (l3)
      expect(getBufferState(result).visualScrollRow).toBe(0);

      act(() => result.current.move('down')); // vc=[3,0] (l4) - scroll should happen（vc=[3,0]（l4）に移るとスクロールが発生すること。）
      // Now: l2, l3, l4 visible. visualScrollRow = 1.
      // l2、l3、l4 が表示され、visualScrollRow = 1 になる。
      let state = getBufferState(result);
      expect(state.visualScrollRow).toBe(1);
      expect(state.allVisualLines).toEqual(['l1', 'l2', 'l3', 'l4', 'l5']);
      expect(state.viewportVisualLines).toEqual(['l2', 'l3', 'l4']);
      expect(state.visualCursor).toEqual([3, 0]);

      act(() => result.current.move('up')); // vc=[2,0] (l3)
      act(() => result.current.move('up')); // vc=[1,0] (l2)
      expect(getBufferState(result).visualScrollRow).toBe(1);

      act(() => result.current.move('up')); // vc=[0,0] (l1) - scroll up（vc=[0,0]（l1）へ上にスクロールする。）
      // Now: l1, l2, l3 visible. visualScrollRow = 0
      // l1、l2、l3 が表示され、visualScrollRow = 0 に戻る。
      state = getBufferState(result); // Assign to the existing `state` variable（既存の state 変数に代入する。）
      expect(state.visualScrollRow).toBe(0);
      expect(state.allVisualLines).toEqual(['l1', 'l2', 'l3', 'l4', 'l5']);
      expect(state.viewportVisualLines).toEqual(['l1', 'l2', 'l3']);
      expect(state.visualCursor).toEqual([0, 0]);
    });
  });

  describe('Undo/Redo', () => {
    it('should undo and redo an insert operation', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      act(() => result.current.insert('a'));
      expect(getBufferState(result).text).toBe('a');

      act(() => result.current.undo());
      expect(getBufferState(result).text).toBe('');
      expect(getBufferState(result).cursor).toEqual([0, 0]);

      act(() => result.current.redo());
      expect(getBufferState(result).text).toBe('a');
      expect(getBufferState(result).cursor).toEqual([0, 1]);
    });

    it('should undo and redo a newline operation', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'test',
          viewport,
        }),
      );
      act(() => result.current.move('end'));
      act(() => result.current.newline());
      expect(getBufferState(result).text).toBe('test\n');

      act(() => result.current.undo());
      expect(getBufferState(result).text).toBe('test');
      expect(getBufferState(result).cursor).toEqual([0, 4]);

      act(() => result.current.redo());
      expect(getBufferState(result).text).toBe('test\n');
      expect(getBufferState(result).cursor).toEqual([1, 0]);
    });
  });

  describe('Unicode Handling', () => {
    it('insert: should correctly handle multi-byte unicode characters', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      act(() => result.current.insert('你好'));
      const state = getBufferState(result);
      expect(state.text).toBe('你好');
      expect(state.cursor).toEqual([0, 2]); // Cursor is 2 (char count)（カーソル位置は文字数で数えて 2。）
      expect(state.visualCursor).toEqual([0, 2]);
    });

    it('backspace: should correctly delete multi-byte unicode characters', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: '你好',
          viewport,
        }),
      );
      act(() => result.current.move('end')); // cursor at [0,2] （カーソルの位置は [0,2]。）
      act(() => result.current.backspace()); // delete '好'（「好」を削除する。）
      let state = getBufferState(result);
      expect(state.text).toBe('你');
      expect(state.cursor).toEqual([0, 1]);

      act(() => result.current.backspace()); // delete '你'（「你」を削除する。）
      state = getBufferState(result);
      expect(state.text).toBe('');
      expect(state.cursor).toEqual([0, 0]);
    });

    it('move: left/right should treat multi-byte chars as single units for visual cursor', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: '🐶🐱',
          viewport: { width: 5, height: 1 },
        }),
      );
      // Initial: visualCursor [0,0]
      // 初期状態は visualCursor [0,0]。
      act(() => result.current.move('right')); // visualCursor [0,1] (after 🐶)（visualCursor は [0,1]（🐶 の直後）。）
      let state = getBufferState(result);
      expect(state.cursor).toEqual([0, 1]);
      expect(state.visualCursor).toEqual([0, 1]);

      act(() => result.current.move('right')); // visualCursor [0,2] (after 🐱)（visualCursor は [0,2]（🐱 の直後）。）
      state = getBufferState(result);
      expect(state.cursor).toEqual([0, 2]);
      expect(state.visualCursor).toEqual([0, 2]);

      act(() => result.current.move('left')); // visualCursor [0,1] (before 🐱 / after 🐶)（visualCursor は [0,1]（🐶 の直後、🐱 の直前）。）
      state = getBufferState(result);
      expect(state.cursor).toEqual([0, 1]);
      expect(state.visualCursor).toEqual([0, 1]);
    });

    it('move: up/down should work on wrapped lines (regression test)', async () => {
      // Line that wraps into two visual lines
      // Viewport width 10. "0123456789ABCDE" (15 chars)
      // Visual Line 0: "0123456789"
      // Visual Line 1: "ABCDE"
      // 1 行が画面上で 2 行に折り返される例。
      // 幅 10 の表示領域で、15 文字の「0123456789ABCDE」は表示行 0 の「0123456789」と表示行 1 の「ABCDE」に分かれる。
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport: { width: 10, height: 5 },
        }),
      );

      act(() => {
        result.current.setText('0123456789ABCDE');
      });

      // Cursor should be at the end: logical [0, 15], visual [1, 5]
      // カーソルは末尾にあり、論理座標は [0, 15]、表示座標は [1, 5] となること。
      expect(getBufferState(result).cursor).toEqual([0, 15]);
      expect(getBufferState(result).visualCursor).toEqual([1, 5]);

      // Press Up arrow - should move to first visual line
      // This currently fails because handleInput returns false if cursorRow === 0
      // 上矢印で最初の表示行に移ること。
      // 現在は cursorRow === 0 のとき handleInput が false を返すため、この検証は失敗する。
      let handledUp = false;
      act(() => {
        handledUp = result.current.handleInput({
          name: 'up',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\x1b[A',
        });
      });
      expect(handledUp).toBe(true);
      expect(getBufferState(result).visualCursor[0]).toBe(0);

      // Press Down arrow - should move back to second visual line
      // This would also fail if cursorRow is the last logical row
      // 下矢印で 2 番目の表示行に戻ること。
      // cursorRow が論理上の最終行の場合も、同様に失敗する。
      let handledDown = false;
      act(() => {
        handledDown = result.current.handleInput({
          name: 'down',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\x1b[B',
        });
      });
      expect(handledDown).toBe(true);
      expect(getBufferState(result).visualCursor[0]).toBe(1);
    });

    it('moveToVisualPosition: should correctly handle wide characters (Chinese)', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: '你好', // 2 chars, width 4（2 文字で表示幅は 4。）
          viewport: { width: 10, height: 1 },
        }),
      );

      // '你' (width 2): visual 0-1. '好' (width 2): visual 2-3.
      // 「你」は幅 2 で表示列 0～1、「好」は幅 2 で表示列 2～3 を占める。

      // Click on '你' (first half, x=0) -> index 0
      // 「你」の前半（x=0）をクリックするとインデックスは 0。
      act(() => result.current.moveToVisualPosition(0, 0));
      expect(getBufferState(result).cursor).toEqual([0, 0]);

      // Click on '你' (second half, x=1) -> index 1 (after first char)
      // 「你」の後半（x=1）をクリックするとインデックスは 1（最初の文字の直後）。
      act(() => result.current.moveToVisualPosition(0, 1));
      expect(getBufferState(result).cursor).toEqual([0, 1]);

      // Click on '好' (first half, x=2) -> index 1 (before second char)
      // 「好」の前半（x=2）をクリックするとインデックスは 1（2 文字目の直前）。
      act(() => result.current.moveToVisualPosition(0, 2));
      expect(getBufferState(result).cursor).toEqual([0, 1]);

      // Click on '好' (second half, x=3) -> index 2 (after second char)
      // 「好」の後半（x=3）をクリックするとインデックスは 2（2 文字目の直後）。
      act(() => result.current.moveToVisualPosition(0, 3));
      expect(getBufferState(result).cursor).toEqual([0, 2]);
    });
  });

  describe('handleInput', () => {
    it('should insert printable characters', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      act(() => {
        result.current.handleInput({
          name: 'h',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: true,
          sequence: 'h',
        });
      });
      void act(() =>
        result.current.handleInput({
          name: 'i',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: true,
          sequence: 'i',
        }),
      );
      expect(getBufferState(result).text).toBe('hi');
    });

    it('should handle "Enter" key as newline', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      act(() => {
        result.current.handleInput({
          name: 'enter',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: true,
          sequence: '\r',
        });
      });
      expect(getBufferState(result).lines).toEqual(['', '']);
    });

    it('should handle Ctrl+J as newline', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      act(() => {
        result.current.handleInput({
          name: 'j',
          shift: false,
          alt: false,
          ctrl: true,
          cmd: false,
          insertable: false,
          sequence: '\n',
        });
      });
      expect(getBufferState(result).lines).toEqual(['', '']);
    });

    it('should handle Ctrl+B as backward-char', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'abc',
          initialCursorOffset: 3,
          viewport,
        }),
      );
      let handled = false;

      act(() => {
        handled = result.current.handleInput({
          name: 'b',
          shift: false,
          alt: false,
          ctrl: true,
          cmd: false,
          insertable: false,
          sequence: '\u0002',
        });
      });

      expect(handled).toBe(true);
      expect(getBufferState(result).text).toBe('abc');
      expect(getBufferState(result).cursor).toEqual([0, 2]);
    });

    it('should do nothing for a tab key press', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      act(() => {
        result.current.handleInput({
          name: 'tab',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\t',
        });
      });
      expect(getBufferState(result).text).toBe('');
    });

    it('should do nothing for a shift tab key press', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      act(() => {
        result.current.handleInput({
          name: 'tab',
          shift: true,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\u001b[9;2u',
        });
      });
      expect(getBufferState(result).text).toBe('');
    });

    it('should handle CLEAR_INPUT (Ctrl+C)', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
        }),
      );
      expect(getBufferState(result).text).toBe('hello');
      let handled = false;
      act(() => {
        handled = result.current.handleInput({
          name: 'c',
          shift: false,
          alt: false,
          ctrl: true,
          cmd: false,
          insertable: false,
          sequence: '\u0003',
        });
      });
      // CLEAR_INPUT always returns false so the event propagates to the
      // AppContainer QUIT handler for "press Ctrl+C twice to exit" counting.
      // CLEAR_INPUT は常に false を返し、AppContainer の QUIT ハンドラーにイベントを伝える。
      // これによって「Ctrl+C を 2 回押して終了」の回数を数える。
      expect(handled).toBe(false);
      expect(getBufferState(result).text).toBe('');
    });

    it('should NOT handle CLEAR_INPUT if buffer is empty', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      let handled = true;
      act(() => {
        handled = result.current.handleInput({
          name: 'c',
          shift: false,
          alt: false,
          ctrl: true,
          cmd: false,
          insertable: false,
          sequence: '\u0003',
        });
      });
      expect(handled).toBe(false);
    });

    it('should handle "Backspace" key', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'a',
          viewport,
        }),
      );
      act(() => result.current.move('end'));
      act(() => {
        result.current.handleInput({
          name: 'backspace',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\x7f',
        });
      });
      expect(getBufferState(result).text).toBe('');
    });

    it('should handle multiple delete characters in one input', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'abcde',
          viewport,
        }),
      );
      act(() => result.current.move('end')); // cursor at the end （カーソルは末尾にある。）
      expect(getBufferState(result).cursor).toEqual([0, 5]);

      act(() => {
        result.current.handleInput({
          name: 'backspace',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\x7f',
        });
        result.current.handleInput({
          name: 'backspace',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\x7f',
        });
        result.current.handleInput({
          name: 'backspace',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\x7f',
        });
      });
      expect(getBufferState(result).text).toBe('ab');
      expect(getBufferState(result).cursor).toEqual([0, 2]);
    });

    it('should handle inserts that contain delete characters', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'abcde',
          viewport,
        }),
      );
      act(() => result.current.move('end')); // cursor at the end （カーソルは末尾にある。）
      expect(getBufferState(result).cursor).toEqual([0, 5]);

      act(() => {
        result.current.insert('\x7f\x7f\x7f');
      });
      expect(getBufferState(result).text).toBe('ab');
      expect(getBufferState(result).cursor).toEqual([0, 2]);
    });

    it('should handle inserts with a mix of regular and delete characters', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'abcde',
          viewport,
        }),
      );
      act(() => result.current.move('end')); // cursor at the end （カーソルは末尾にある。）
      expect(getBufferState(result).cursor).toEqual([0, 5]);

      act(() => {
        result.current.insert('\x7fI\x7f\x7fNEW');
      });
      expect(getBufferState(result).text).toBe('abcNEW');
      expect(getBufferState(result).cursor).toEqual([0, 6]);
    });

    it('should handle arrow keys for movement', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'ab',
          viewport,
        }),
      );
      act(() => result.current.move('end')); // cursor [0,2]（カーソル位置は [0,2]。）
      act(() => {
        result.current.handleInput({
          name: 'left',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\x1b[D',
        });
      });
      expect(getBufferState(result).cursor).toEqual([0, 1]);
      act(() => {
        result.current.handleInput({
          name: 'right',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\x1b[C',
        });
      });
      expect(getBufferState(result).cursor).toEqual([0, 2]);
    });

    it('should strip ANSI escape codes when pasting text', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const textWithAnsi = '\x1B[31mHello\x1B[0m \x1B[32mWorld\x1B[0m';
      // Simulate pasting by calling handleInput with a string longer than 1 char
      // handleInput に 1 文字より長い文字列を渡し、貼り付けを模擬する。
      act(() => {
        result.current.handleInput({
          name: '',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: true,
          sequence: textWithAnsi,
        });
      });
      expect(getBufferState(result).text).toBe('Hello World');
    });

    it('should handle VSCode terminal Shift+Enter as newline', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      act(() => {
        result.current.handleInput({
          name: 'enter',
          shift: true,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: true,
          sequence: '\r',
        });
      }); // Simulates Shift+Enter in VSCode terminal（VS Code の端末での Shift+Enter を模擬する。）
      expect(getBufferState(result).lines).toEqual(['', '']);
    });

    it('should correctly handle repeated pasting of long text', async () => {
      const longText = `not only five centuries, but also the leap into electronic typesetting, remaining essentially unchanged. It was popularised in the 1960s with the release of Letraset sheets containing Lorem Ipsum passages, and more recently with desktop publishing software like Aldus PageMaker including versions of Lorem Ipsum.

Why do we use it?
It is a long established fact that a reader will be distracted by the readable content of a page when looking at its layout. The point of using Lorem Ipsum is that it has a more-or-less normal distribution of letters, as opposed to using 'Content here, content here', making it look like readable English. Many desktop publishing packages and web page editors now use Lorem Ipsum as their default model text, and a search for 'lorem ipsum' will uncover many web sites still in their infancy. Various versions have evolved over the years, sometimes by accident, sometimes on purpose (injected humour and the like).

Where does it come from?
Contrary to popular belief, Lorem Ipsum is not simply random text. It has roots in a piece of classical Latin literature from 45 BC, making it over 2000 years old. Richard McClintock, a Latin professor at Hampden-Sydney College in Virginia, looked up one of the more obscure Latin words, consectetur, from a Lore
`;
      const { result } = await renderHook(() => useTextBuffer({ viewport }));

      // Simulate pasting the long text multiple times
      // 長いテキストを繰り返し貼り付ける操作を模擬する。
      act(() => {
        result.current.insert(longText, { paste: true });
        result.current.insert(longText, { paste: true });
        result.current.insert(longText, { paste: true });
      });

      const state = getBufferState(result);
      // Check that the text is the result of three concatenations of unique placeholders.
      // Now that ID generation is in the reducer, they are correctly unique even when batched.
      // 異なるプレースホルダー三つをつないだテキストになることを確認する。
      // ID をリデューサー内で生成するようになったので、一括処理でも互いに重複しない。
      expect(state.lines).toStrictEqual([
        '[Pasted Text: 8 lines][Pasted Text: 8 lines #2][Pasted Text: 8 lines #3]',
      ]);
      expect(result.current.pastedContent['[Pasted Text: 8 lines]']).toBe(
        longText,
      );
      expect(result.current.pastedContent['[Pasted Text: 8 lines #2]']).toBe(
        longText,
      );
      expect(result.current.pastedContent['[Pasted Text: 8 lines #3]']).toBe(
        longText,
      );
      const expectedCursorPos = offsetToLogicalPos(
        state.text,
        state.text.length,
      );
      expect(state.cursor).toEqual(expectedCursorPos);
    });
  });

  // More tests would be needed for:
  // - setText, replaceRange
  // - deleteWordLeft, deleteWordRight
  // - More complex undo/redo scenarios
  // - Selection and clipboard (copy/paste) - might need clipboard API mocks or internal state check
  // - All edge cases for visual scrolling and wrapping with different viewport sizes and text content.
  // 今後さらに検証したいのは、setText と replaceRange、deleteWordLeft と deleteWordRight、複雑な取り消し・やり直し、選択とクリップボードのコピー・貼り付け（クリップボード API のモックや内部状態の確認が必要な場合がある）、さまざまな表示領域とテキストにおけるスクロールや折り返しの境界条件。

  describe('replaceRange', () => {
    it('should replace a single-line range with single-line text', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: '@pac',
          viewport,
        }),
      );
      act(() => result.current.replaceRange(0, 1, 0, 4, 'packages'));
      const state = getBufferState(result);
      expect(state.text).toBe('@packages');
      expect(state.cursor).toEqual([0, 9]); // cursor after 'typescript'（カーソルは「typescript」の直後。）
    });

    it('should replace a multi-line range with single-line text', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'hello\nworld\nagain',
          viewport,
        }),
      );
      act(() => result.current.replaceRange(0, 2, 1, 3, ' new ')); // replace 'llo\nwor' with ' new '（「llo\nwor」を「 new 」に置き換える。）
      const state = getBufferState(result);
      expect(state.text).toBe('he new ld\nagain');
      expect(state.cursor).toEqual([0, 7]); // cursor after ' new '（カーソルは「 new 」の直後。）
    });

    it('should delete a range when replacing with an empty string', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'hello world',
          viewport,
        }),
      );
      act(() => result.current.replaceRange(0, 5, 0, 11, '')); // delete ' world'（「 world」を削除する。）
      const state = getBufferState(result);
      expect(state.text).toBe('hello');
      expect(state.cursor).toEqual([0, 5]);
    });

    it('should handle replacing at the beginning of the text', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'world',
          viewport,
        }),
      );
      act(() => result.current.replaceRange(0, 0, 0, 0, 'hello '));
      const state = getBufferState(result);
      expect(state.text).toBe('hello world');
      expect(state.cursor).toEqual([0, 6]);
    });

    it('should handle replacing at the end of the text', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'hello',
          viewport,
        }),
      );
      act(() => result.current.replaceRange(0, 5, 0, 5, ' world'));
      const state = getBufferState(result);
      expect(state.text).toBe('hello world');
      expect(state.cursor).toEqual([0, 11]);
    });

    it('should handle replacing the entire buffer content', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'old text',
          viewport,
        }),
      );
      act(() => result.current.replaceRange(0, 0, 0, 8, 'new text'));
      const state = getBufferState(result);
      expect(state.text).toBe('new text');
      expect(state.cursor).toEqual([0, 8]);
    });

    it('should correctly replace with unicode characters', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'hello *** world',
          viewport,
        }),
      );
      act(() => result.current.replaceRange(0, 6, 0, 9, '你好'));
      const state = getBufferState(result);
      expect(state.text).toBe('hello 你好 world');
      expect(state.cursor).toEqual([0, 8]); // after '你好'（「你好」の直後。）
    });

    it('should handle invalid range by returning false and not changing text', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'test',
          viewport,
        }),
      );
      act(() => {
        result.current.replaceRange(0, 5, 0, 3, 'fail'); // startCol > endCol in same line（同じ行内で startCol が endCol を上回る。）
      });

      expect(getBufferState(result).text).toBe('test');

      act(() => {
        result.current.replaceRange(1, 0, 0, 0, 'fail'); // startRow > endRow
      });
      expect(getBufferState(result).text).toBe('test');
    });

    it('replaceRange: multiple lines with a single character', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'first\nsecond\nthird',
          viewport,
        }),
      );
      act(() => result.current.replaceRange(0, 2, 2, 3, 'X')); // Replace 'rst\nsecond\nthi'（「rst\nsecond\nthi」を置き換える。）
      const state = getBufferState(result);
      expect(state.text).toBe('fiXrd');
      expect(state.cursor).toEqual([0, 3]); // After 'X'（「X」の直後。）
    });

    it('should replace a single-line range with multi-line text', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'one two three',
          viewport,
        }),
      );
      // Replace "two" with "new\nline"
      // 「two」を「new\nline」に置き換える。
      act(() => result.current.replaceRange(0, 4, 0, 7, 'new\nline'));
      const state = getBufferState(result);
      expect(state.lines).toEqual(['one new', 'line three']);
      expect(state.text).toBe('one new\nline three');
      expect(state.cursor).toEqual([1, 4]); // cursor after 'line'（カーソルは「line」の直後。）
    });
  });

  describe('Input Sanitization', () => {
    const createInput = (sequence: string) => ({
      name: '',
      shift: false,
      alt: false,
      ctrl: false,
      cmd: false,
      insertable: true,
      sequence,
    });
    it.each([
      {
        input: '\x1B[31mHello\x1B[0m \x1B[32mWorld\x1B[0m',
        expected: 'Hello World',
        desc: 'ANSI escape codes',
      },
      {
        input: 'H\x07e\x08l\x0Bl\x0Co',
        expected: 'Hello',
        desc: 'control characters',
      },
      {
        input: '\u001B[4mH\u001B[0mello',
        expected: 'Hello',
        desc: 'mixed ANSI and control characters',
      },
      {
        input: '\u001B[4mPasted\u001B[4m Text',
        expected: 'Pasted Text',
        desc: 'pasted text with ANSI',
      },
    ])('should strip $desc from input', async ({ input, expected }) => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      act(() => {
        result.current.handleInput(createInput(input));
      });
      expect(getBufferState(result).text).toBe(expected);
    });

    it('should not strip standard characters or newlines', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const validText = 'Hello World\nThis is a test.';
      act(() => {
        result.current.handleInput(createInput(validText));
      });
      expect(getBufferState(result).text).toBe(validText);
    });

    it('should sanitize large text (>5000 chars) and strip unsafe characters', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const unsafeChars = '\x07\x08\x0B\x0C';
      const largeTextWithUnsafe =
        'safe text'.repeat(600) + unsafeChars + 'more safe text';

      expect(largeTextWithUnsafe.length).toBeGreaterThan(5000);

      act(() => {
        result.current.handleInput({
          name: '',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: true,
          sequence: largeTextWithUnsafe,
        });
      });

      const resultText = getBufferState(result).text;
      expect(resultText).not.toContain('\x07');
      expect(resultText).not.toContain('\x08');
      expect(resultText).not.toContain('\x0B');
      expect(resultText).not.toContain('\x0C');
      expect(resultText).toContain('safe text');
      expect(resultText).toContain('more safe text');
    });

    it('should sanitize large ANSI text (>5000 chars) and strip escape codes', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const largeTextWithAnsi =
        '\x1B[31m' +
        'red text'.repeat(800) +
        '\x1B[0m' +
        '\x1B[32m' +
        'green text'.repeat(200) +
        '\x1B[0m';

      expect(largeTextWithAnsi.length).toBeGreaterThan(5000);

      act(() => {
        result.current.handleInput({
          name: '',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: true,
          sequence: largeTextWithAnsi,
        });
      });

      const resultText = getBufferState(result).text;
      expect(resultText).not.toContain('\x1B[31m');
      expect(resultText).not.toContain('\x1B[32m');
      expect(resultText).not.toContain('\x1B[0m');
      expect(resultText).toContain('red text');
      expect(resultText).toContain('green text');
    });

    it('should not strip popular emojis', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));
      const emojis = '🐍🐳🦀🦄';
      act(() => {
        result.current.handleInput({
          name: '',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: true,
          sequence: emojis,
        });
      });
      expect(getBufferState(result).text).toBe(emojis);
    });
  });

  describe('inputFilter', () => {
    it('should filter input based on the provided filter function', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,

          inputFilter: (text) => text.replace(/[^0-9]/g, ''),
        }),
      );

      act(() => result.current.insert('a1b2c3'));
      expect(getBufferState(result).text).toBe('123');
    });

    it('should handle empty result from filter', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,

          inputFilter: (text) => text.replace(/[^0-9]/g, ''),
        }),
      );

      act(() => result.current.insert('abc'));
      expect(getBufferState(result).text).toBe('');
    });

    it('should filter pasted text', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,

          inputFilter: (text) => text.toUpperCase(),
        }),
      );

      act(() => result.current.insert('hello', { paste: true }));
      expect(getBufferState(result).text).toBe('HELLO');
    });

    it('should not filter newlines if they are allowed by the filter', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,

          inputFilter: (text) => text, // Allow everything including newlines（改行を含めてすべてを許可する。）
        }),
      );

      act(() => result.current.insert('a\nb'));
      // The insert function splits by newline and inserts separately if it detects them.
      // If the filter allows them, they should be handled correctly by the subsequent logic in insert.
      // insert 関数は改行を検出すると、そこで分割した各部分を個別に挿入する。
      // フィルターが改行を許せば、その後の insert の処理で正しく扱えること。
      expect(getBufferState(result).text).toBe('a\nb');
    });

    it('should filter before newline check in insert', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,

          inputFilter: (text) => text.replace(/\n/g, ''), // Filter out newlines（改行をフィルターで除く。）
        }),
      );

      act(() => result.current.insert('a\nb'));
      expect(getBufferState(result).text).toBe('ab');
    });
  });

  describe('stripAnsi', () => {
    it('should correctly strip ANSI escape codes', async () => {
      const textWithAnsi = '\x1B[31mHello\x1B[0m World';
      expect(stripAnsi(textWithAnsi)).toBe('Hello World');
    });

    it('should handle multiple ANSI codes', async () => {
      const textWithMultipleAnsi = '\x1B[1m\x1B[34mBold Blue\x1B[0m Text';
      expect(stripAnsi(textWithMultipleAnsi)).toBe('Bold Blue Text');
    });

    it('should not modify text without ANSI codes', async () => {
      const plainText = 'Plain text';
      expect(stripAnsi(plainText)).toBe('Plain text');
    });

    it('should handle empty string', async () => {
      expect(stripAnsi('')).toBe('');
    });
  });

  describe('Memoization', () => {
    it('should keep action references stable across re-renders', async () => {
      const { result, rerender } = await renderHook(() =>
        useTextBuffer({ viewport }),
      );

      const initialInsert = result.current.insert;
      const initialBackspace = result.current.backspace;
      const initialMove = result.current.move;
      const initialHandleInput = result.current.handleInput;

      rerender();

      expect(result.current.insert).toBe(initialInsert);
      expect(result.current.backspace).toBe(initialBackspace);
      expect(result.current.move).toBe(initialMove);
      expect(result.current.handleInput).toBe(initialHandleInput);
    });

    it('should have memoized actions that operate on the latest state', async () => {
      const { result } = await renderHook(() => useTextBuffer({ viewport }));

      // Store a reference to the memoized insert function.
      // メモ化した insert 関数への参照を保存する。
      const memoizedInsert = result.current.insert;

      // Update the buffer state.
      // バッファの状態を更新する。
      act(() => {
        result.current.insert('hello');
      });
      expect(getBufferState(result).text).toBe('hello');

      // Now, call the original memoized function reference.
      // 先に保存しておいた、メモ化した関数の参照を呼び出す。
      act(() => {
        memoizedInsert(' world');
      });

      // It should have operated on the updated state.
      // 更新後の状態に対して処理されたこと。
      expect(getBufferState(result).text).toBe('hello world');
    });
  });

  describe('singleLine mode', () => {
    it('should not insert a newline character when singleLine is true', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,

          singleLine: true,
        }),
      );
      act(() => result.current.insert('\n'));
      const state = getBufferState(result);
      expect(state.text).toBe('');
      expect(state.lines).toEqual(['']);
    });

    it('should not create a new line when newline() is called and singleLine is true', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'ab',
          viewport,

          singleLine: true,
        }),
      );
      act(() => result.current.move('end')); // cursor at [0,2] （カーソルの位置は [0,2]。）
      act(() => result.current.newline());
      const state = getBufferState(result);
      expect(state.text).toBe('ab');
      expect(state.lines).toEqual(['ab']);
      expect(state.cursor).toEqual([0, 2]);
    });

    it('should not handle "Enter" key as newline when singleLine is true', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,

          singleLine: true,
        }),
      );
      act(() => {
        result.current.handleInput({
          name: 'enter',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: true,
          sequence: '\r',
        });
      });
      expect(getBufferState(result).lines).toEqual(['']);
    });

    it('should not print anything for function keys when singleLine is true', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,

          singleLine: true,
        }),
      );
      act(() => {
        result.current.handleInput({
          name: 'f1',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
          insertable: false,
          sequence: '\u001bOP',
        });
      });
      expect(getBufferState(result).lines).toEqual(['']);
    });

    it('should strip newlines from pasted text when singleLine is true', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          viewport,

          singleLine: true,
        }),
      );
      act(() => result.current.insert('hello\nworld', { paste: true }));
      const state = getBufferState(result);
      expect(state.text).toBe('helloworld');
      expect(state.lines).toEqual(['helloworld']);
    });
  });
});

describe('offsetToLogicalPos', () => {
  it.each([
    { text: 'any text', offset: 0, expected: [0, 0], desc: 'offset 0' },
    { text: 'hello', offset: 0, expected: [0, 0], desc: 'single line start' },
    { text: 'hello', offset: 2, expected: [0, 2], desc: 'single line middle' },
    { text: 'hello', offset: 5, expected: [0, 5], desc: 'single line end' },
    { text: 'hello', offset: 10, expected: [0, 5], desc: 'beyond end clamps' },
    {
      text: 'a\n\nc',
      offset: 0,
      expected: [0, 0],
      desc: 'empty lines - first char',
    },
    {
      text: 'a\n\nc',
      offset: 1,
      expected: [0, 1],
      desc: 'empty lines - end of first',
    },
    {
      text: 'a\n\nc',
      offset: 2,
      expected: [1, 0],
      desc: 'empty lines - empty line',
    },
    {
      text: 'a\n\nc',
      offset: 3,
      expected: [2, 0],
      desc: 'empty lines - last line start',
    },
    {
      text: 'a\n\nc',
      offset: 4,
      expected: [2, 1],
      desc: 'empty lines - last line end',
    },
    {
      text: 'hello\n',
      offset: 5,
      expected: [0, 5],
      desc: 'newline end - before newline',
    },
    {
      text: 'hello\n',
      offset: 6,
      expected: [1, 0],
      desc: 'newline end - after newline',
    },
    {
      text: 'hello\n',
      offset: 7,
      expected: [1, 0],
      desc: 'newline end - beyond',
    },
    {
      text: '\nhello',
      offset: 0,
      expected: [0, 0],
      desc: 'newline start - first line',
    },
    {
      text: '\nhello',
      offset: 1,
      expected: [1, 0],
      desc: 'newline start - second line',
    },
    {
      text: '\nhello',
      offset: 3,
      expected: [1, 2],
      desc: 'newline start - middle of second',
    },
    { text: '', offset: 0, expected: [0, 0], desc: 'empty string at 0' },
    { text: '', offset: 5, expected: [0, 0], desc: 'empty string beyond' },
    {
      text: '你好\n世界',
      offset: 0,
      expected: [0, 0],
      desc: 'unicode - start',
    },
    {
      text: '你好\n世界',
      offset: 1,
      expected: [0, 1],
      desc: 'unicode - after first char',
    },
    {
      text: '你好\n世界',
      offset: 2,
      expected: [0, 2],
      desc: 'unicode - end first line',
    },
    {
      text: '你好\n世界',
      offset: 3,
      expected: [1, 0],
      desc: 'unicode - second line start',
    },
    {
      text: '你好\n世界',
      offset: 4,
      expected: [1, 1],
      desc: 'unicode - second line middle',
    },
    {
      text: '你好\n世界',
      offset: 5,
      expected: [1, 2],
      desc: 'unicode - second line end',
    },
    {
      text: '你好\n世界',
      offset: 6,
      expected: [1, 2],
      desc: 'unicode - beyond',
    },
    {
      text: 'abc\ndef',
      offset: 3,
      expected: [0, 3],
      desc: 'at newline - end of line',
    },
    {
      text: 'abc\ndef',
      offset: 4,
      expected: [1, 0],
      desc: 'at newline - after newline',
    },
    { text: '🐶🐱', offset: 0, expected: [0, 0], desc: 'emoji - start' },
    { text: '🐶🐱', offset: 1, expected: [0, 1], desc: 'emoji - middle' },
    { text: '🐶🐱', offset: 2, expected: [0, 2], desc: 'emoji - end' },
  ])('should handle $desc', async ({ text, offset, expected }) => {
    expect(offsetToLogicalPos(text, offset)).toEqual(expected);
  });

  describe('multi-line text', () => {
    const text = 'hello\nworld\n123';

    it.each([
      { offset: 0, expected: [0, 0], desc: 'start of first line' },
      { offset: 3, expected: [0, 3], desc: 'middle of first line' },
      { offset: 5, expected: [0, 5], desc: 'end of first line' },
      { offset: 6, expected: [1, 0], desc: 'start of second line' },
      { offset: 8, expected: [1, 2], desc: 'middle of second line' },
      { offset: 11, expected: [1, 5], desc: 'end of second line' },
      { offset: 12, expected: [2, 0], desc: 'start of third line' },
      { offset: 13, expected: [2, 1], desc: 'middle of third line' },
      { offset: 15, expected: [2, 3], desc: 'end of third line' },
      { offset: 20, expected: [2, 3], desc: 'beyond end' },
    ])(
      'should return $expected for $desc (offset $offset)',
      ({ offset, expected }) => {
        expect(offsetToLogicalPos(text, offset)).toEqual(expected);
      },
    );
  });
});

describe('logicalPosToOffset', () => {
  it('should convert row/col position to offset correctly', async () => {
    const lines = ['hello', 'world', '123'];

    // Line 0: "hello" (5 chars)
    // 行 0 は「hello」の 5 文字。
    expect(logicalPosToOffset(lines, 0, 0)).toBe(0); // Start of 'hello' （'hello' の先頭）
    expect(logicalPosToOffset(lines, 0, 3)).toBe(3); // 'l' in 'hello'（「hello」の「l」。）
    expect(logicalPosToOffset(lines, 0, 5)).toBe(5); // End of 'hello' （'hello' の末尾）

    // Line 1: "world" (5 chars), offset starts at 6 (5 + 1 for newline)
    // 行 1 は「world」の 5 文字。
    // 開始オフセットは 6（前の 5 文字と改行 1 文字）。
    expect(logicalPosToOffset(lines, 1, 0)).toBe(6); // Start of 'world' （'world' の先頭）
    expect(logicalPosToOffset(lines, 1, 2)).toBe(8); // 'r' in 'world'（「world」の「r」。）
    expect(logicalPosToOffset(lines, 1, 5)).toBe(11); // End of 'world'（「world」の末尾。）

    // Line 2: "123" (3 chars), offset starts at 12 (5 + 1 + 5 + 1)
    // 行 2 は「123」の 3 文字。
    // 開始オフセットは 12（5 + 1 + 5 + 1）。
    expect(logicalPosToOffset(lines, 2, 0)).toBe(12); // Start of '123'（「123」の先頭。）
    expect(logicalPosToOffset(lines, 2, 1)).toBe(13); // '2' in '123'（「123」の「2」。）
    expect(logicalPosToOffset(lines, 2, 3)).toBe(15); // End of '123'（「123」の末尾。）
  });

  it('should handle empty lines', async () => {
    const lines = ['a', '', 'c'];

    expect(logicalPosToOffset(lines, 0, 0)).toBe(0); // 'a'
    expect(logicalPosToOffset(lines, 0, 1)).toBe(1); // End of 'a'（「a」の末尾。）
    expect(logicalPosToOffset(lines, 1, 0)).toBe(2); // Empty line（空行。）
    expect(logicalPosToOffset(lines, 2, 0)).toBe(3); // 'c'
    expect(logicalPosToOffset(lines, 2, 1)).toBe(4); // End of 'c'（「c」の末尾。）
  });

  it('should handle single empty line', async () => {
    const lines = [''];

    expect(logicalPosToOffset(lines, 0, 0)).toBe(0);
  });

  it('should be inverse of offsetToLogicalPos', async () => {
    const lines = ['hello', 'world', '123'];
    const text = lines.join('\n');

    // Test round-trip conversion
    // 変換して元の表現に戻ることを確認する。
    for (let offset = 0; offset <= text.length; offset++) {
      const [row, col] = offsetToLogicalPos(text, offset);
      const convertedOffset = logicalPosToOffset(lines, row, col);
      expect(convertedOffset).toBe(offset);
    }
  });

  it('should handle out-of-bounds positions', async () => {
    const lines = ['hello'];

    // Beyond end of line
    // 行末を超えた位置。
    expect(logicalPosToOffset(lines, 0, 10)).toBe(5); // Clamps to end of line（行末に収める。）

    // Beyond array bounds - should clamp to the last line
    // 配列の範囲外なら最終行に収めること。
    expect(logicalPosToOffset(lines, 5, 0)).toBe(0); // Clamps to start of last line (row 0)（最終行の先頭（行 0）に収める。）
    expect(logicalPosToOffset(lines, 5, 10)).toBe(5); // Clamps to end of last line（最終行の末尾に収める。）
  });
});

const createTestState = (
  lines: string[],
  cursorRow: number,
  cursorCol: number,
  viewportWidth = 80,
): TextBufferState => {
  const text = lines.join('\n');
  let state = textBufferReducer(initialState, {
    type: 'set_text',
    payload: text,
  });
  state = textBufferReducer(state, {
    type: 'set_cursor',
    payload: { cursorRow, cursorCol, preferredCol: null },
  });
  state = textBufferReducer(state, {
    type: 'set_viewport',
    payload: { width: viewportWidth, height: 24 },
  });
  return state;
};

describe('textBufferReducer vim operations', () => {
  describe('vim_delete_line', () => {
    it('should delete a single line including newline in multi-line text', async () => {
      const state = createTestState(['line1', 'line2', 'line3'], 1, 2);

      const action: TextBufferAction = {
        type: 'vim_delete_line',
        payload: { count: 1 },
      };

      const result = textBufferReducer(state, action);
      expect(result).toHaveOnlyValidCharacters();

      // After deleting line2, we should have line1 and line3, with cursor on line3 (now at index 1)
      // line2 の削除後は line1 と line3 が残り、カーソルは line3（新しいインデックス 1）にあること。
      expect(result.lines).toEqual(['line1', 'line3']);
      expect(result.cursorRow).toBe(1);
      expect(result.cursorCol).toBe(0);
    });

    it('should delete multiple lines when count > 1', async () => {
      const state = createTestState(['line1', 'line2', 'line3', 'line4'], 1, 0);

      const action: TextBufferAction = {
        type: 'vim_delete_line',
        payload: { count: 2 },
      };

      const result = textBufferReducer(state, action);
      expect(result).toHaveOnlyValidCharacters();

      // Should delete line2 and line3, leaving line1 and line4
      // line2 と line3 を削除し、line1 と line4 が残ること。
      expect(result.lines).toEqual(['line1', 'line4']);
      expect(result.cursorRow).toBe(1);
      expect(result.cursorCol).toBe(0);
    });

    it('should clear single line content when only one line exists', async () => {
      const state = createTestState(['only line'], 0, 5);

      const action: TextBufferAction = {
        type: 'vim_delete_line',
        payload: { count: 1 },
      };

      const result = textBufferReducer(state, action);
      expect(result).toHaveOnlyValidCharacters();

      // Should clear the line content but keep the line
      // 行の内容を消しても、行自体は残ること。
      expect(result.lines).toEqual(['']);
      expect(result.cursorRow).toBe(0);
      expect(result.cursorCol).toBe(0);
    });

    it('should handle deleting the last line properly', async () => {
      const state = createTestState(['line1', 'line2'], 1, 0);

      const action: TextBufferAction = {
        type: 'vim_delete_line',
        payload: { count: 1 },
      };

      const result = textBufferReducer(state, action);
      expect(result).toHaveOnlyValidCharacters();

      // Should delete the last line completely, not leave empty line
      // 最終行は空行を残さず完全に削除すること。
      expect(result.lines).toEqual(['line1']);
      expect(result.cursorRow).toBe(0);
      expect(result.cursorCol).toBe(0);
    });

    it('should handle deleting all lines and maintain valid state for subsequent paste', async () => {
      const state = createTestState(['line1', 'line2', 'line3', 'line4'], 0, 0);

      // Delete all 4 lines with 4dd
      // 4dd で 4 行すべてを削除する。
      const deleteAction: TextBufferAction = {
        type: 'vim_delete_line',
        payload: { count: 4 },
      };

      const afterDelete = textBufferReducer(state, deleteAction);
      expect(afterDelete).toHaveOnlyValidCharacters();

      // After deleting all lines, should have one empty line
      // 全行削除後に一つの空行が残ること。
      expect(afterDelete.lines).toEqual(['']);
      expect(afterDelete.cursorRow).toBe(0);
      expect(afterDelete.cursorCol).toBe(0);

      // Now paste multiline content - this should work correctly
      // 続けて複数行の内容を貼り付け、正しく動作することを確認する。
      const pasteAction: TextBufferAction = {
        type: 'insert',
        payload: 'new1\nnew2\nnew3\nnew4',
      };

      const afterPaste = textBufferReducer(afterDelete, pasteAction);
      expect(afterPaste).toHaveOnlyValidCharacters();

      // All lines including the first one should be present
      // 最初の行を含むすべての行が存在すること。
      expect(afterPaste.lines).toEqual(['new1', 'new2', 'new3', 'new4']);
      expect(afterPaste.cursorRow).toBe(3);
      expect(afterPaste.cursorCol).toBe(4);
    });
  });
});

describe('Unicode helper functions', () => {
  describe('findWordEndInLine with Unicode', () => {
    it('should handle combining characters', async () => {
      // café with combining accent
      // 結合アクセント記号を使った café。
      const cafeWithCombining = 'cafe\u0301';
      const result = findWordEndInLine(cafeWithCombining + ' test', 0);
      expect(result).toBe(3); // End of 'café' at base character 'e', not combining accent（「café」の末尾は結合アクセント記号ではなく、基底文字の e の位置。）
    });

    it('should handle precomposed characters with diacritics', async () => {
      // café with precomposed é (U+00E9)
      // 合成済みの é（U+00E9）を使った café。
      const cafePrecomposed = 'café';
      const result = findWordEndInLine(cafePrecomposed + ' test', 0);
      expect(result).toBe(3); // End of 'café' at precomposed character 'é'（「café」の末尾は合成済みの文字 é の位置。）
    });

    it('should return null when no word end found', async () => {
      const result = findWordEndInLine('   ', 0);
      expect(result).toBeNull(); // No word end found in whitespace-only string string（空白だけの文字列には単語の末尾が見つからない。）
    });
  });

  describe('findNextWordStartInLine with Unicode', () => {
    it('should handle right-to-left text', async () => {
      const result = findNextWordStartInLine('hello مرحبا world', 0);
      expect(result).toBe(6); // Start of Arabic word（アラビア語の単語の先頭。）
    });

    it('should handle Chinese characters', async () => {
      const result = findNextWordStartInLine('hello 你好 world', 0);
      expect(result).toBe(6); // Start of Chinese word（中国語の単語の先頭。）
    });

    it('should return null at end of line', async () => {
      const result = findNextWordStartInLine('hello', 10);
      expect(result).toBeNull();
    });

    it('should handle combining characters', async () => {
      // café with combining accent + next word
      // 結合アクセント記号を使った café と後続の単語。
      const textWithCombining = 'cafe\u0301 test';
      const result = findNextWordStartInLine(textWithCombining, 0);
      expect(result).toBe(6); // Start of 'test' after 'café ' (combining char makes string longer)（「café 」に続く「test」の先頭。結合文字がある分、文字列が長くなる。）
    });

    it('should handle precomposed characters with diacritics', async () => {
      // café with precomposed é + next word
      // 合成済みの é を使った café と後続の単語。
      const textPrecomposed = 'café test';
      const result = findNextWordStartInLine(textPrecomposed, 0);
      expect(result).toBe(5); // Start of 'test' after 'café '（「café 」に続く「test」の先頭。）
    });
  });

  describe('isWordCharStrict with Unicode', () => {
    it('should return true for ASCII word characters', async () => {
      expect(isWordCharStrict('a')).toBe(true);
      expect(isWordCharStrict('Z')).toBe(true);
      expect(isWordCharStrict('0')).toBe(true);
      expect(isWordCharStrict('_')).toBe(true);
    });

    it('should return false for punctuation', async () => {
      expect(isWordCharStrict('.')).toBe(false);
      expect(isWordCharStrict(',')).toBe(false);
      expect(isWordCharStrict('!')).toBe(false);
    });

    it('should return true for non-Latin scripts', async () => {
      expect(isWordCharStrict('你')).toBe(true); // Chinese character（中国語の文字。）
      expect(isWordCharStrict('م')).toBe(true); // Arabic character（アラビア文字。）
    });

    it('should return false for whitespace', async () => {
      expect(isWordCharStrict(' ')).toBe(false);
      expect(isWordCharStrict('\t')).toBe(false);
    });
  });

  describe('cpLen with Unicode', () => {
    it('should handle combining characters', async () => {
      expect(cpLen('é')).toBe(1); // Precomposed（合成済みの文字。）
      expect(cpLen('e\u0301')).toBe(2); // e + combining acute（e と結合アキュートアクセント。）
    });

    it('should handle Chinese and Arabic text', async () => {
      expect(cpLen('hello 你好 world')).toBe(14); // 5 + 1 + 2 + 1 + 5 = 14
      expect(cpLen('hello مرحبا world')).toBe(17);
    });
  });

  describe('useTextBuffer CJK Navigation', () => {
    const viewport = { width: 80, height: 24 };

    it('should navigate by word in Chinese', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: '你好世界',
          initialCursorOffset: 4, // End of string（文字列の末尾。）
          viewport,
        }),
      );

      // Initial state: cursor at end (index 2 in code points if 4 is length? wait. length is 2 code points? No. '你好世界' length is 4.)
      // '你好世界' length is 4. Code points length is 4.
      // 初期状態ではカーソルは末尾にある。
      // 長さが 4 ならコードポイントのインデックスは 2 だろうか、それとも全体が 2 コードポイントだろうか。
      // 実際には「你好世界」の長さは 4 で、コードポイントも 4 個ある。

      // Move word left
      // 単語単位で左に移動する。
      act(() => {
        result.current.move('wordLeft');
      });

      // Should be at start of "世界" (index 2)
      // "你好世界" -> "你好" | "世界"
      // 「世界」の先頭（インデックス 2）にあること。
      // 「你好世界」を「你好」と「世界」の間で区切った位置。
      expect(result.current.cursor[1]).toBe(2);

      // Move word left again
      // もう一度、単語単位で左に移動する。
      act(() => {
        result.current.move('wordLeft');
      });

      // Should be at start of "你好" (index 0)
      // 「你好」の先頭（インデックス 0）にあること。
      expect(result.current.cursor[1]).toBe(0);

      // Move word left again (should stay at 0)
      // もう一度、単語単位で左に移動する。
      // 位置 0 のままになること。
      act(() => {
        result.current.move('wordLeft');
      });
      expect(result.current.cursor[1]).toBe(0);

      // Move word right
      // 単語単位で右に移動する。
      act(() => {
        result.current.move('wordRight');
      });

      // Should be at end of "你好" (index 2)
      // 「你好」の末尾（インデックス 2）にあること。
      expect(result.current.cursor[1]).toBe(2);

      // Move word right again
      // もう一度、単語単位で右に移動する。
      act(() => {
        result.current.move('wordRight');
      });

      // Should be at end of "世界" (index 4)
      // 「世界」の末尾（インデックス 4）にあること。
      expect(result.current.cursor[1]).toBe(4);

      // Move word right again (should stay at end)
      // もう一度、単語単位で右に移動する。
      // 末尾にとどまること。
      act(() => {
        result.current.move('wordRight');
      });
      expect(result.current.cursor[1]).toBe(4);
    });

    it('should navigate mixed English and Chinese', async () => {
      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: 'Hello你好World',
          initialCursorOffset: 10, // End（末尾。）
          viewport,
        }),
      );

      // Hello (5) + 你好 (2) + World (5) = 12 chars.
      // initialCursorOffset 10? 'Hello你好World'.length is 12.
      // Let's set it to end.
      // Hello の 5 文字、「你好」の 2 文字、World の 5 文字で計 12 文字。
      // initialCursorOffset は 10 だろうか。
      // 「Hello你好World」の長さは 12 なので、末尾に設定する。

      act(() => {
        result.current.move('end');
      });
      expect(result.current.cursor[1]).toBe(12);

      // wordLeft -> start of "World" (index 7)
      // wordLeft で「World」の先頭（インデックス 7）に移る。
      act(() => result.current.move('wordLeft'));
      expect(result.current.cursor[1]).toBe(7);

      // wordLeft -> start of "你好" (index 5)
      // wordLeft で「你好」の先頭（インデックス 5）に移動する。
      act(() => result.current.move('wordLeft'));
      expect(result.current.cursor[1]).toBe(5);

      // wordLeft -> start of "Hello" (index 0)
      // wordLeft で「Hello」の先頭（インデックス 0）に移る。
      act(() => result.current.move('wordLeft'));
      expect(result.current.cursor[1]).toBe(0);

      // wordLeft -> start of line (should stay at 0)
      // wordLeft で行頭へ移動する。
      // インデックス 0 にとどまること。
      act(() => result.current.move('wordLeft'));
      expect(result.current.cursor[1]).toBe(0);
    });
  });
});

const mockPlatform = (platform: string) => {
  vi.stubGlobal(
    'process',
    Object.create(process, {
      platform: {
        get: () => platform,
      },
    }),
  );
};

describe('Transformation Utilities', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('getTransformedImagePath', () => {
    beforeEach(() => mockPlatform('linux'));

    it('should transform a simple image path', async () => {
      expect(getTransformedImagePath('@test.png')).toBe('[Image test.png]');
    });

    it('should handle paths with directories', async () => {
      expect(getTransformedImagePath('@path/to/image.jpg')).toBe(
        '[Image image.jpg]',
      );
    });

    it('should truncate long filenames', async () => {
      expect(getTransformedImagePath('@verylongfilename1234567890.png')).toBe(
        '[Image ...1234567890.png]',
      );
    });

    it('should handle different image extensions', async () => {
      expect(getTransformedImagePath('@test.jpg')).toBe('[Image test.jpg]');
      expect(getTransformedImagePath('@test.jpeg')).toBe('[Image test.jpeg]');
      expect(getTransformedImagePath('@test.gif')).toBe('[Image test.gif]');
      expect(getTransformedImagePath('@test.webp')).toBe('[Image test.webp]');
      expect(getTransformedImagePath('@test.svg')).toBe('[Image test.svg]');
      expect(getTransformedImagePath('@test.bmp')).toBe('[Image test.bmp]');
    });

    it('should handle POSIX-style forward-slash paths on any platform', async () => {
      const input = '@C:/Users/foo/screenshots/image2x.png';
      expect(getTransformedImagePath(input)).toBe('[Image image2x.png]');
    });

    it('should handle escaped spaces in paths', async () => {
      const input = '@path/to/my\\ file.png';
      expect(getTransformedImagePath(input)).toBe('[Image my file.png]');
    });

    it('should strip at-command quote wrappers for quoted image paths', async () => {
      const input = '@"C:\\Users\\me\\clipboard-31b92566.png"';
      expect(getTransformedImagePath(input)).toBe(
        '[Image ...d-31b92566.png]',
      );
    });
  });

  describe('getTransformationsForLine', () => {
    it('does not render SVG paths as image attachments', () => {
      expect(calculateTransformationsForLine('Read @diagram.svg')).toEqual([]);
    });

    it('should find transformations in a line', async () => {
      const line = 'Check out @test.png and @another.jpg';
      const result = calculateTransformationsForLine(line);

      expect(result).toHaveLength(2);
      expect(result[0]).toMatchObject({
        logicalText: '@test.png',
        collapsedText: '[Image test.png]',
      });
      expect(result[1]).toMatchObject({
        logicalText: '@another.jpg',
        collapsedText: '[Image another.jpg]',
      });
    });

    it('should handle no transformations', async () => {
      const line = 'Just some regular text';
      const result = calculateTransformationsForLine(line);
      expect(result).toEqual([]);
    });

    it('should handle empty line', async () => {
      const result = calculateTransformationsForLine('');
      expect(result).toEqual([]);
    });

    it('should keep adjacent image paths as separate transformations', async () => {
      const line = '@a.png@b.png@c.png';
      const result = calculateTransformationsForLine(line);
      expect(result).toHaveLength(3);
      expect(result[0].logicalText).toBe('@a.png');
      expect(result[1].logicalText).toBe('@b.png');
      expect(result[2].logicalText).toBe('@c.png');
    });

    it('should handle multiple transformations in a row', async () => {
      const line = '@a.png @b.png @c.png';
      const result = calculateTransformationsForLine(line);
      expect(result).toHaveLength(3);
    });

    it('should include the closing quote in quoted image path transformations', async () => {
      const line = '@"C:\\Users\\me\\clipboard-31b92566.png"';
      const transformations = calculateTransformationsForLine(line);
      expect(transformations).toHaveLength(1);
      expect(transformations[0]).toMatchObject({
        logicalText: line,
        collapsedText: '[Image ...d-31b92566.png]',
      });

      const result = calculateTransformedLine(line, 0, [1, 0], transformations);
      expect(result.transformedLine).toBe('[Image ...d-31b92566.png]');
      expect(result.transformedLine).not.toContain(']"');
    });
  });

  describe('getTransformUnderCursor', () => {
    const transformations: Transformation[] = [
      {
        logStart: 5,
        logEnd: 14,
        logicalText: '@test.png',
        collapsedText: '[Image @test.png]',
        type: 'image',
      },
      {
        logStart: 20,
        logEnd: 31,
        logicalText: '@another.jpg',
        collapsedText: '[Image @another.jpg]',
        type: 'image',
      },
    ];

    it('should find transformation when cursor is inside it', async () => {
      const result = getTransformUnderCursor(0, 7, [transformations]);
      expect(result).toEqual(transformations[0]);
    });

    it('should find transformation when cursor is at start', async () => {
      const result = getTransformUnderCursor(0, 5, [transformations]);
      expect(result).toEqual(transformations[0]);
    });

    it('should NOT find transformation when cursor is at end', async () => {
      const result = getTransformUnderCursor(0, 14, [transformations]);
      expect(result).toBeNull();
    });

    it('should return null when cursor is not on a transformation', async () => {
      const result = getTransformUnderCursor(0, 2, [transformations]);
      expect(result).toBeNull();
    });

    it('should handle empty transformations array', async () => {
      const result = getTransformUnderCursor(0, 5, []);
      expect(result).toBeNull();
    });

    it('regression: should not find paste transformation when clicking one character after it', async () => {
      const pasteId = '[Pasted Text: 5 lines]';
      const line = pasteId + ' suffix';
      const transformations = calculateTransformationsForLine(line);
      const pasteTransform = transformations.find((t) => t.type === 'paste');
      expect(pasteTransform).toBeDefined();

      const endPos = pasteTransform!.logEnd;
      // Position strictly at end should be null
      // ちょうど末尾の位置なら null になること。
      expect(getTransformUnderCursor(0, endPos, [transformations])).toBeNull();
      // Position inside should be found
      // 範囲内の位置は見つかること。
      expect(getTransformUnderCursor(0, endPos - 1, [transformations])).toEqual(
        pasteTransform,
      );
    });
  });

  describe('calculateTransformedLine', () => {
    it('should transform a line with one transformation', async () => {
      const line = 'Check out @test.png';
      const transformations = calculateTransformationsForLine(line);
      const result = calculateTransformedLine(line, 0, [0, 0], transformations);

      expect(result.transformedLine).toBe('Check out [Image test.png]');
      expect(result.transformedToLogMap).toHaveLength(27); // Length includes all characters in the transformed line（変換後の行のすべての文字を長さに含める。）

      // Test that we have proper mappings
      // 位置の対応付けが正しいことを検証する。
      expect(result.transformedToLogMap[0]).toBe(0); // 'C'
      expect(result.transformedToLogMap[9]).toBe(9); // ' ' before transformation（変換前の空白。）
    });

    it('should handle cursor inside transformation', async () => {
      const line = 'Check out @test.png';
      const transformations = calculateTransformationsForLine(line);
      // Cursor at '@' (position 10 in the line)
      // カーソルは @ の位置（行内の位置 10）。
      const result = calculateTransformedLine(
        line,
        0,
        [0, 10],
        transformations,
      );

      // Should show full path when cursor is on it
      // カーソルがパス上にあれば、パス全体が見えること。
      expect(result.transformedLine).toBe('Check out @test.png');
      // When expanded, each character maps to itself
      // 展開時は各文字が自分自身に対応する。
      expect(result.transformedToLogMap[10]).toBe(10); // '@'
    });

    it('should handle line with no transformations', async () => {
      const line = 'Just some text';
      const result = calculateTransformedLine(line, 0, [0, 0], []);

      expect(result.transformedLine).toBe(line);
      // Each visual position should map directly to logical position + trailing
      // 各表示位置が論理位置に直接対応し、末尾の位置も含むこと。
      expect(result.transformedToLogMap).toHaveLength(15); // 14 chars + 1 trailing（14 文字に加え、末尾に 1 か所。）
      expect(result.transformedToLogMap[0]).toBe(0);
      expect(result.transformedToLogMap[13]).toBe(13);
      expect(result.transformedToLogMap[14]).toBe(14); // Trailing position（末尾の位置。）
    });

    it('should handle empty line', async () => {
      const result = calculateTransformedLine('', 0, [0, 0], []);
      expect(result.transformedLine).toBe('');
      expect(result.transformedToLogMap).toEqual([0]); // Just the trailing position（末尾の位置だけ。）
    });
  });

  describe('Layout Caching and Invalidation', () => {
    it.each([
      {
        desc: 'via setText',
        actFn: (result: { current: TextBuffer }) =>
          result.current.setText('changed line'),
        expected: 'changed line',
      },
      {
        desc: 'via replaceRange',
        actFn: (result: { current: TextBuffer }) =>
          result.current.replaceRange(0, 0, 0, 13, 'changed line'),
        expected: 'changed line',
      },
    ])(
      'should invalidate cache when line content changes $desc',
      async ({ actFn, expected }) => {
        const viewport = { width: 80, height: 24 };
        const { result } = await renderHookWithProviders(() =>
          useTextBuffer({
            initialText: 'original line',
            viewport,
            escapePastedPaths: true,
          }),
        );

        const originalLayout = result.current.visualLayout;

        act(() => {
          actFn(result);
        });

        expect(result.current.visualLayout).not.toBe(originalLayout);
        expect(result.current.allVisualLines[0]).toBe(expected);
      },
    );

    it('should invalidate cache when viewport width changes', async () => {
      const viewport = { width: 80, height: 24 };
      const { result, rerender } = await renderHookWithProviders(
        ({ vp }) =>
          useTextBuffer({
            initialText:
              'a very long line that will wrap when the viewport is small',
            viewport: vp,
            escapePastedPaths: true,
          }),
        { initialProps: { vp: viewport } },
      );

      const originalLayout = result.current.visualLayout;

      // Shrink viewport to force wrapping change
      // 表示領域を縮めて折り返し位置を変える。
      rerender({ vp: { width: 10, height: 24 } });

      expect(result.current.visualLayout).not.toBe(originalLayout);
      expect(result.current.allVisualLines.length).toBeGreaterThan(1);
    });

    it('should correctly handle cursor expansion/collapse in cached layout', async () => {
      const viewport = { width: 80, height: 24 };
      const text = 'Check @image.png here';
      const { result } = await renderHookWithProviders(() =>
        useTextBuffer({
          initialText: text,
          viewport,
          escapePastedPaths: true,
        }),
      );

      // Cursor at start (collapsed)
      // カーソルは先頭。
      // 表示は折りたたまれている。
      act(() => {
        result.current.moveToOffset(0);
      });
      expect(result.current.allVisualLines[0]).toContain('[Image image.png]');

      // Move cursor onto the @path (expanded)
      // カーソルを @path の上に移すと展開される。
      act(() => {
        result.current.moveToOffset(7); // onto @（@ の位置へ。）
      });
      expect(result.current.allVisualLines[0]).toContain('@image.png');
      expect(result.current.allVisualLines[0]).not.toContain(
        '[Image image.png]',
      );

      // Move cursor away (collapsed again)
      // カーソルを離すと再び折りたたまれる。
      act(() => {
        result.current.moveToOffset(0);
      });
      expect(result.current.allVisualLines[0]).toContain('[Image image.png]');
    });

    it('should reuse cache for unchanged lines during editing', async () => {
      const viewport = { width: 80, height: 24 };
      const initialText = 'line 1\nline 2\nline 3';
      const { result } = await renderHookWithProviders(() =>
        useTextBuffer({
          initialText,
          viewport,
          escapePastedPaths: true,
        }),
      );

      const layout1 = result.current.visualLayout;

      // Edit line 1
      // 1 行目を編集する。
      act(() => {
        result.current.moveToOffset(0);
        result.current.insert('X');
      });

      const layout2 = result.current.visualLayout;
      expect(layout2).not.toBe(layout1);

      // Verify that visual lines for line 2 and 3 (indices 1 and 2 in visualLines)
      // are identical in content if not in object reference (the arrays are rebuilt, but contents are cached)
      // 2、3 行目の表示行（visualLines 内のインデックス 1、2）の内容が変わらないことを確認する。
      // 配列は作り直されるので参照が同じとは限らないが、内容はキャッシュされる。
      expect(result.current.allVisualLines[1]).toBe('line 2');
      expect(result.current.allVisualLines[2]).toBe('line 3');
    });
  });

  describe('Scroll Regressions', () => {
    const scrollViewport: Viewport = { width: 80, height: 5 };

    it('should not show empty viewport when collapsing a large paste that was scrolled', async () => {
      const largeContent =
        'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10';
      const placeholder = '[Pasted Text: 10 lines]';

      const { result } = await renderHook(() =>
        useTextBuffer({
          initialText: placeholder,
          viewport: scrollViewport,
        }),
      );

      // Setup: paste large content
      // 準備として大きな内容を貼り付ける。
      act(() => {
        result.current.setText('');
        result.current.insert(largeContent, { paste: true });
      });

      // Expand it
      // 貼り付けた内容を展開する。
      act(() => {
        result.current.togglePasteExpansion(placeholder, 0, 0);
      });

      // Verify scrolled state
      // スクロール位置を確認する。
      expect(result.current.visualScrollRow).toBe(5);

      // Collapse it
      // 貼り付けた内容を折りたたむ。
      act(() => {
        result.current.togglePasteExpansion(placeholder, 9, 0);
      });

      // Verify viewport is NOT empty immediately (clamping in useMemo)
      // 直後の表示領域が空にならないことを確認する。
      // useMemo で位置を範囲内に収める。
      expect(result.current.allVisualLines.length).toBe(1);
      expect(result.current.viewportVisualLines.length).toBe(1);
      expect(result.current.viewportVisualLines[0]).toBe(placeholder);
    });
  });
});
