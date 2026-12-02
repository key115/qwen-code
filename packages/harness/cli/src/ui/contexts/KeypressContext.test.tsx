/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { coreEvents, CoreEvent, runLogger } from '@qwen-code/core';
import { act, type ReactNode } from 'react';
import { renderHook, renderHookWithProviders } from '../../test-utils/render.js';
import { createMockSettings } from '../../test-utils/settings.js';
import { waitFor } from '../../test-utils/async.js';
import {
  vi,
  afterAll,
  beforeAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
} from 'vitest';
import {
  KeypressProvider,
  useKeypressContext,
  ESC_TIMEOUT,
  shouldSubmitFastReturnAfterInsertable,
  type Key,
} from './KeypressContext.js';
import { InternalStdinContext, useStdin } from 'ink';
import { EventEmitter as NodeEventEmitter } from 'node:events';
import { EventEmitter as InkEventEmitter } from '../../ink/events/emitter.js';
import { InputEvent } from '../../ink/events/input-event.js';
import {
  INITIAL_STATE,
  parseMultipleKeypresses,
  type ParsedKey,
} from '../../ink/parse-keypress.js';
import { useTextBuffer } from '../components/shared/text-buffer.js';
import { SettingsContext } from './SettingsContext.js';

// Mock the 'ink' module to control stdin
// 標準入力を制御するため 'ink' モジュールをモックにする。
vi.mock('ink', async (importOriginal) => {
  const original = await importOriginal<typeof import('ink')>();
  return {
    ...original,
    useStdin: vi.fn(),
  };
});

const { relaunchMock } = vi.hoisted(() => ({ relaunchMock: vi.fn() }));

// Only the relaunch is stubbed; the rest of editorUtils stays real so the
// provider tree used by other tests in this file still resolves editors.
// 再起動だけをスタブにする。
// このファイルの他のテストで使うプロバイダーツリーが引き続きエディターを解決できるよう、editorUtils の残りは本物を使う。
vi.mock('../utils/editorUtils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/editorUtils.js')>()),
  relaunchActiveExternalEditor: relaunchMock,
}));

const PASTE_START = '\x1B[200~';
const PASTE_END = '\x1B[201~';
// readline will not emit most incomplete kitty sequences but it will give
// up on sequences like this where the modifier (135) has more than two digits.
// readline は未完の Kitty シーケンスの大半を出力しないが、ここでの 135 のように修飾値が 3 桁以上のときは途中で解析を諦める。
const INCOMPLETE_KITTY_SEQUENCE = '\x1b[97;135';

class MockStdin extends NodeEventEmitter {
  isTTY = true;
  setRawMode = vi.fn();
  override on = this.addListener;
  override removeListener = super.removeListener;
  resume = vi.fn();
  pause = vi.fn();

  write(text: string) {
    this.emit('data', text);
  }
}

/** An InputEvent for one ordinary key, shaped as CC Ink's parser emits it. */
// CC Ink のパーサーが出力する形式で、通常のキー一つを表す InputEvent。
function createKeyInputEvent(
  sequence: string,
  overrides: Partial<ParsedKey> = {},
): InputEvent {
  const keypress: ParsedKey = {
    kind: 'key',
    name: sequence,
    fn: false,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    sequence,
    raw: sequence,
    isPasted: false,
    ...overrides,
  };
  return new InputEvent(keypress);
}

/** Ctrl+<letter>, which is how the two escape hatches arrive. */
// Ctrl+英字。
// 二つの例外操作はこの形式で届く。
function createCtrlKeyInputEvent(letter: string): InputEvent {
  return createKeyInputEvent(String.fromCharCode(letter.charCodeAt(0) - 96), {
    name: letter,
    ctrl: true,
  });
}

function createPastedInputEvent(sequence: string): InputEvent {
  return new InputEvent({
    kind: 'key',
    name: '',
    fn: false,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    sequence,
    raw: sequence,
    isPasted: true,
  } satisfies ParsedKey);
}

function createKeypressWrapper(
  internalEventEmitter: InkEventEmitter,
  stdin: MockStdin,
  setRawMode: (value: boolean) => void,
) {
  return function KeypressWrapper({ children }: { children: ReactNode }) {
    return (
      <InternalStdinContext.Provider
        value={{
          stdin: stdin as unknown as NodeJS.ReadStream,
          setRawMode,
          isRawModeSupported: true,
          internal_exitOnCtrlC: true,
          internal_eventEmitter: internalEventEmitter,
          internal_querier: null,
        }}
      >
        <SettingsContext.Provider value={createMockSettings()}>
          <KeypressProvider>{children}</KeypressProvider>
        </SettingsContext.Provider>
      </InternalStdinContext.Provider>
    );
  };
}

// Helper function to setup keypress test with standard configuration
// 標準設定でキー入力のテストを準備する補助関数。
const setupKeypressTest = async () => {
  const keyHandler = vi.fn();

  const { result } = await renderHookWithProviders(() => useKeypressContext());
  act(() => result.current.subscribe(keyHandler));

  return { result, keyHandler };
};

describe('KeypressContext', () => {
  let stdin: MockStdin;
  const mockSetRawMode = vi.fn();

  beforeAll(() => vi.useFakeTimers());
  afterAll(() => vi.useRealTimers());

  beforeEach(() => {
    vi.clearAllMocks();
    stdin = new MockStdin();
    (useStdin as Mock).mockReturnValue({
      stdin,
      setRawMode: mockSetRawMode,
    });
  });

  describe('decoded input delivery', () => {
    it.each([
      ['plain CJK', '一', '一'],
      ['multiple CJK characters', '你好', '你好'],
      ['Kitty CJK', '\x1b[19968u', '一'],
      ['Kitty CJK with NumLock', '\x1b[19968;129u', '一'],
      ['Kitty accented letter', '\x1b[233u', 'é'],
      ['Kitty emoji', '\x1b[128077u', '👍'],
      ['modifyOtherKeys CJK', '\x1b[27;1;19968~', '一'],
      ['application keypad', '\x1bOp', '0'],
      ['bracketed paste', '\x1b[200~你好\x1b[201~', '你好'],
    ])('inserts %s into the text buffer', async (_name, raw, expected) => {
      const emitter = new InkEventEmitter();
      const { result } = await renderHook(
        () => ({
          keypress: useKeypressContext(),
          buffer: useTextBuffer({ viewport: { width: 80, height: 5 } }),
        }),
        { wrapper: createKeypressWrapper(emitter, stdin, mockSetRawMode) },
      );
      act(() => {
        result.current.keypress.subscribe((key) => {
          result.current.buffer.handleInput(key);
        });
      });
      const [events] = parseMultipleKeypresses(INITIAL_STATE, raw);
      act(() => {
        for (const event of events) {
          expect(event.kind).toBe('key');
          emitter.emit('input', new InputEvent(event as ParsedKey));
        }
      });
      expect(result.current.buffer.text).toBe(expected);
    });

    it.each([
      ['Ctrl+A', '\x1b[97;5u', 'a', true, false],
      ['Alt+B', '\x1b[98;3u', 'b', false, true],
      ['left arrow', '\x1b[D', 'left', false, false],
      ['unmapped function key', '\x1b[57450u', '', false, false],
    ])(
      'preserves the raw sequence for %s',
      async (_name, raw, name, ctrl, alt) => {
        const emitter = new InkEventEmitter();
        const handler = vi.fn();
        const { result } = await renderHook(() => useKeypressContext(), {
          wrapper: createKeypressWrapper(emitter, stdin, mockSetRawMode),
        });
        act(() => result.current.subscribe(handler));
        const [events] = parseMultipleKeypresses(INITIAL_STATE, raw);
        act(() =>
          emitter.emit('input', new InputEvent(events[0] as ParsedKey)),
        );
        expect(handler).toHaveBeenCalledWith(
          expect.objectContaining({
            name,
            ctrl,
            alt,
            sequence: raw,
            insertable: false,
          }),
        );
      },
    );
  });

  describe('Enter key handling', () => {
    // skip: 现存失败
    it.skip.each([
      {
        name: 'regular enter key (keycode 13)',
        sequence: '\x1b[13u',
      },
      {
        name: 'numpad enter key (keycode 57414)',
        sequence: '\x1b[57414u',
      },
    ])('should recognize $name in kitty protocol', async ({ sequence }) => {
      const { keyHandler } = await setupKeypressTest();

      act(() => stdin.write(sequence));

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'enter',
          shift: false,
          ctrl: false,
          cmd: false,
        }),
      );
    });

    // skip: 现存失败
    it.skip('should handle backslash return', async () => {
      const { keyHandler } = await setupKeypressTest();

      act(() => stdin.write('\\\r'));

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'enter',
          shift: true,
          ctrl: false,
          cmd: false,
        }),
      );
    });

    // skip: 现存失败
    it.skip.each([
      {
        modifier: 'Shift',
        sequence: '\x1b[57414;2u',
        expected: { shift: true, ctrl: false, cmd: false },
      },
      {
        modifier: 'Ctrl',
        sequence: '\x1b[57414;5u',
        expected: { shift: false, ctrl: true, cmd: false },
      },
      {
        modifier: 'Alt',
        sequence: '\x1b[57414;3u',
        expected: { shift: false, alt: true, ctrl: false, cmd: false },
      },
    ])(
      'should handle numpad enter with $modifier modifier',
      async ({ sequence, expected }) => {
        const { keyHandler } = await setupKeypressTest();

        act(() => stdin.write(sequence));

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'enter',
            ...expected,
          }),
        );
      },
    );

    // skip: 现存失败
    it.skip('should recognize \n (LF) as ctrl+j', async () => {
      const { keyHandler } = await setupKeypressTest();

      act(() => stdin.write('\n'));

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'j',
          shift: false,
          ctrl: true,
          cmd: false,
        }),
      );
    });

    // skip: 现存失败
    it.skip('should recognize \\x1b\\n as Alt+Enter (return with meta)', async () => {
      const { keyHandler } = await setupKeypressTest();

      act(() => stdin.write('\x1b\n'));

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'enter',
          shift: false,
          alt: true,
          ctrl: false,
          cmd: false,
        }),
      );
    });
  });

  describe('Fast return buffering', () => {
    const key = (overrides: Partial<Key>): Key => ({
      name: '',
      shift: false,
      alt: false,
      ctrl: false,
      cmd: false,
      insertable: true,
      sequence: 'hello',
      ...overrides,
    });

    it('should allow fast return to submit after single-line insertable text', () => {
      expect(shouldSubmitFastReturnAfterInsertable(key({}))).toBe(true);
    });

    it.each(['hello\rworld', 'hello\nworld', 'hello\r\nworld', 'hello\\'])(
      'should not submit fast return after paste-like or continued text %#',
      (sequence) => {
        expect(
          shouldSubmitFastReturnAfterInsertable(key({ sequence })),
        ).toBe(false);
      },
    );

    it('should not submit fast return after paste or non-insertable keys', () => {
      expect(
        shouldSubmitFastReturnAfterInsertable(key({ name: 'paste' })),
      ).toBe(false);
      expect(
        shouldSubmitFastReturnAfterInsertable(
          key({ insertable: false, sequence: '\r' }),
        ),
      ).toBe(false);
      expect(shouldSubmitFastReturnAfterInsertable(null)).toBe(false);
    });
  });

  describe('Escape key handling', () => {
    // skip: 现存失败
    it.skip('should recognize escape key (keycode 27) in kitty protocol', async () => {
      const { keyHandler } = await setupKeypressTest();

      // Send kitty protocol sequence for escape: ESC[27u
      // Escape の Kitty プロトコルシーケンス ESC[27u を送る。
      act(() => {
        stdin.write('\x1b[27u');
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'escape',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        }),
      );
    });

    // skip: 现存失败
    it.skip('should stop propagation when a higher priority handler returns true', async () => {
      const higherPriorityHandler = vi.fn(() => true);
      const lowerPriorityHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => {
        result.current.subscribe(higherPriorityHandler); // High（高い優先度。）
        result.current.subscribe(lowerPriorityHandler); // Normal（通常の優先度。）
      });

      act(() => stdin.write('\x1b[27u'));

      expect(higherPriorityHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'escape' }),
      );
      expect(lowerPriorityHandler).not.toHaveBeenCalled();
    });

    // skip: 现存失败
    it.skip('should continue propagation when a higher priority handler does not consume the event', async () => {
      const higherPriorityHandler = vi.fn(() => false);
      const lowerPriorityHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => {
        result.current.subscribe(higherPriorityHandler); // High（高い優先度。）
        result.current.subscribe(lowerPriorityHandler); // Normal（通常の優先度。）
      });

      act(() => stdin.write('\x1b[27u'));

      expect(higherPriorityHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'escape' }),
      );
      expect(lowerPriorityHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'escape' }),
      );
    });

    // skip: 现存失败
    it.skip('should handle double Escape', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );
      act(() => result.current.subscribe(keyHandler));

      act(() => {
        stdin.write('\x1b');
        vi.advanceTimersByTime(10);
        stdin.write('\x1b');
        expect(keyHandler).not.toHaveBeenCalled();
        vi.advanceTimersByTime(ESC_TIMEOUT);

        expect(keyHandler).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            name: 'escape',
            shift: false,
            alt: false,
            cmd: false,
          }),
        );
        expect(keyHandler).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            name: 'escape',
            shift: false,
            alt: false,
            cmd: false,
          }),
        );
      });
    });

    // skip: 现存失败
    it.skip('should handle lone Escape key (keycode 27) with timeout when kitty protocol is enabled', async () => {
      // Use real timers for this test to avoid issues with stream/buffer timing
      // ストリームやバッファの処理時刻による問題を避けるため、このテストでは実際のタイマーを使う。
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );
      act(() => result.current.subscribe(keyHandler));

      // Send just ESC
      // ESC だけを送る。
      act(() => {
        stdin.write('\x1b');

        // Should be buffered initially
        // 最初はバッファに保持すること。
        expect(keyHandler).not.toHaveBeenCalled();

        vi.advanceTimersByTime(ESC_TIMEOUT + 10);

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'escape',
            shift: false,
            alt: false,
            cmd: false,
          }),
        );
      });
    });
  });

  describe('Tab, Backspace, and Space handling', () => {
    // skip: 现存失败
    it.skip.each([
      {
        name: 'Tab key',
        inputSequence: '\x1b[9u',
        expected: { name: 'tab', shift: false },
      },
      {
        name: 'Shift+Tab',
        inputSequence: '\x1b[9;2u',
        expected: { name: 'tab', shift: true },
      },
      {
        name: 'Backspace',
        inputSequence: '\x1b[127u',
        expected: { name: 'backspace', alt: false, cmd: false },
      },
      {
        name: 'Alt+Backspace',
        inputSequence: '\x1b[127;3u',
        expected: { name: 'backspace', alt: true, cmd: false },
      },
      {
        name: 'Ctrl+Backspace',
        inputSequence: '\x1b[127;5u',
        expected: { name: 'backspace', alt: false, ctrl: true, cmd: false },
      },
      {
        name: 'Shift+Space',
        inputSequence: '\x1b[32;2u',
        expected: {
          name: 'space',
          shift: true,
          insertable: true,
          sequence: ' ',
        },
      },
      {
        name: 'Ctrl+Space',
        inputSequence: '\x1b[32;5u',
        expected: {
          name: 'space',
          ctrl: true,
          insertable: false,
          sequence: '\x1b[32;5u',
        },
      },
    ])(
      'should recognize $name in kitty protocol',
      async ({ inputSequence, expected }) => {
        const { keyHandler } = await setupKeypressTest();

        act(() => {
          stdin.write(inputSequence);
        });

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            ...expected,
          }),
        );
      },
    );
  });

  describe('paste mode', () => {
    // skip: 现存失败
    it.skip.each([
      {
        name: 'handle multiline paste as a single event',
        pastedText: 'This \n is \n a \n multiline \n paste.',
        writeSequence: (text: string) => {
          stdin.write(PASTE_START);
          stdin.write(text);
          stdin.write(PASTE_END);
        },
      },
      {
        name: 'handle paste start code split over multiple writes',
        pastedText: 'pasted content',
        writeSequence: (text: string) => {
          stdin.write(PASTE_START.slice(0, 3));
          stdin.write(PASTE_START.slice(3));
          stdin.write(text);
          stdin.write(PASTE_END);
        },
      },
      {
        name: 'handle paste end code split over multiple writes',
        pastedText: 'pasted content',
        writeSequence: (text: string) => {
          stdin.write(PASTE_START);
          stdin.write(text);
          stdin.write(PASTE_END.slice(0, 3));
          stdin.write(PASTE_END.slice(3));
        },
      },
    ])('should $name', async ({ pastedText, writeSequence }) => {
      const keyHandler = vi.fn();

      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      act(() => writeSequence(pastedText));

      await waitFor(() => {
        expect(keyHandler).toHaveBeenCalledTimes(1);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'paste',
          sequence: pastedText,
        }),
      );
    });

    it('should forward empty bracketed paste events', async () => {
      const keyHandler = vi.fn();
      const internalEventEmitter = new InkEventEmitter();

      const { result } = await renderHook(() => useKeypressContext(), {
        wrapper: createKeypressWrapper(
          internalEventEmitter,
          stdin,
          mockSetRawMode,
        ),
      });

      act(() => result.current.subscribe(keyHandler));

      act(() => {
        internalEventEmitter.emit('input', createPastedInputEvent(''));
      });

      await waitFor(() => {
        expect(keyHandler).toHaveBeenCalledTimes(1);
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'paste',
          sequence: '',
        }),
      );
    });

    // skip: 现存失败
    it.skip('should parse valid OSC 52 response', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      const base64Data = Buffer.from('Hello OSC 52').toString('base64');
      const sequence = `\x1b]52;c;${base64Data}\x07`;

      act(() => stdin.write(sequence));

      await waitFor(() => {
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'paste',
            sequence: 'Hello OSC 52',
          }),
        );
      });
    });

    // skip: 现存失败
    it.skip('should handle split OSC 52 response', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      const base64Data = Buffer.from('Split Paste').toString('base64');
      const sequence = `\x1b]52;c;${base64Data}\x07`;

      // Split the sequence
      // シーケンスを分割する。
      const part1 = sequence.slice(0, 5);
      const part2 = sequence.slice(5);

      act(() => stdin.write(part1));
      act(() => stdin.write(part2));

      await waitFor(() => {
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'paste',
            sequence: 'Split Paste',
          }),
        );
      });
    });

    // skip: 现存失败
    it.skip('should handle OSC 52 response terminated by ESC \\', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      const base64Data = Buffer.from('Terminated by ST').toString('base64');
      const sequence = `\x1b]52;c;${base64Data}\x1b\\`;

      act(() => stdin.write(sequence));

      await waitFor(() => {
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'paste',
            sequence: 'Terminated by ST',
          }),
        );
      });
    });

    it('should ignore unknown OSC sequences', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      const sequence = `\x1b]1337;File=name=Zm9vCg==\x07`;

      act(() => stdin.write(sequence));

      await act(async () => {
        vi.advanceTimersByTime(0);
      });

      expect(keyHandler).not.toHaveBeenCalled();
    });

    it('should ignore invalid OSC 52 format', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      const sequence = `\x1b]52;x;notbase64\x07`;

      act(() => stdin.write(sequence));

      await act(async () => {
        vi.advanceTimersByTime(0);
      });

      expect(keyHandler).not.toHaveBeenCalled();
    });
  });

  describe('debug keystroke logging', () => {
    let debugLoggerSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      debugLoggerSpy = vi.spyOn(runLogger, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      debugLoggerSpy.mockRestore();
    });

    // skip: 现存失败
    it.skip('should not log keystrokes when debugKeystrokeLogging is false', async () => {
      const keyHandler = vi.fn();

      const { result } = await renderHookWithProviders(
        () => useKeypressContext(),
        {
          settings: createMockSettings({
            general: { debugKeystrokeLogging: false },
          }),
        },
      );

      act(() => result.current.subscribe(keyHandler));

      // Send a kitty sequence
      // Kitty のシーケンスを送る。
      act(() => {
        stdin.write('\x1b[27u');
      });

      expect(keyHandler).toHaveBeenCalled();
      expect(debugLoggerSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('[DEBUG] Kitty'),
      );
    });

    // skip: 现存失败
    it.skip('should log kitty buffer accumulation when debugKeystrokeLogging is true', async () => {
      const keyHandler = vi.fn();

      const { result } = await renderHookWithProviders(
        () => useKeypressContext(),
        {
          settings: createMockSettings({
            general: { debugKeystrokeLogging: true },
          }),
        },
      );

      act(() => result.current.subscribe(keyHandler));

      // Send a complete kitty sequence for escape
      // Escape を表す完全な Kitty シーケンスを送る。
      act(() => stdin.write('\x1b[27u'));

      expect(debugLoggerSpy).toHaveBeenCalledWith(
        `[DEBUG] Raw StdIn: ${JSON.stringify('\x1b[27u')}`,
      );
    });

    // skip: 现存失败
    it.skip('should show char codes when debugKeystrokeLogging is true even without debug mode', async () => {
      const keyHandler = vi.fn();

      const { result } = await renderHookWithProviders(
        () => useKeypressContext(),
        {
          settings: createMockSettings({
            general: { debugKeystrokeLogging: true },
          }),
        },
      );

      act(() => result.current.subscribe(keyHandler));

      // Send incomplete kitty sequence
      // 未完の Kitty シーケンスを送る。
      act(() => stdin.write(INCOMPLETE_KITTY_SEQUENCE));

      // Verify debug logging for accumulation
      // バッファへの蓄積がデバッグログに記録されることを確認する。
      expect(debugLoggerSpy).toHaveBeenCalledWith(
        `[DEBUG] Raw StdIn: ${JSON.stringify(INCOMPLETE_KITTY_SEQUENCE)}`,
      );
    });
  });

  describe('Parameterized functional keys', () => {
    // skip: 现存失败
    it.skip.each([
      // CSI-u numeric keys
      // CSI-u で表す数値キー。
      { sequence: `\x1b[53;5u`, expected: { name: '5', ctrl: true } },
      { sequence: `\x1b[51;2u`, expected: { name: '3', shift: true } },
      // ModifyOtherKeys
      { sequence: `\x1b[27;2;13~`, expected: { name: 'enter', shift: true } },
      { sequence: `\x1b[27;5;13~`, expected: { name: 'enter', ctrl: true } },
      { sequence: `\x1b[27;5;9~`, expected: { name: 'tab', ctrl: true } },
      {
        sequence: `\x1b[27;6;9~`,
        expected: { name: 'tab', shift: true, ctrl: true },
      },
      // Unicode CJK (Kitty/modifyOtherKeys scalar values)
      // Unicode の CJK 文字。
      // Kitty または modifyOtherKeys のスカラー値。
      {
        sequence: '\x1b[44032u',
        expected: { name: '가', sequence: '가', insertable: true },
      },
      {
        sequence: '\x1b[27;1;44032~',
        expected: { name: '가', sequence: '가', insertable: true },
      },
      // XTerm Function Key
      // XTerm のファンクションキー。
      { sequence: `\x1b[1;129A`, expected: { name: 'up' } },
      { sequence: `\x1b[1;2H`, expected: { name: 'home', shift: true } },
      { sequence: `\x1b[1;5F`, expected: { name: 'end', ctrl: true } },
      { sequence: `\x1b[1;1P`, expected: { name: 'f1' } },
      {
        sequence: `\x1b[1;3Q`,
        expected: { name: 'f2', alt: true, cmd: false },
      },
      // Tilde Function Keys
      // チルダ形式のファンクションキー。
      { sequence: `\x1b[3~`, expected: { name: 'delete' } },
      { sequence: `\x1b[5~`, expected: { name: 'pageup' } },
      { sequence: `\x1b[6~`, expected: { name: 'pagedown' } },
      { sequence: `\x1b[1~`, expected: { name: 'home' } },
      { sequence: `\x1b[4~`, expected: { name: 'end' } },
      { sequence: `\x1b[2~`, expected: { name: 'insert' } },
      { sequence: `\x1b[11~`, expected: { name: 'f1' } },
      { sequence: `\x1b[17~`, expected: { name: 'f6' } },
      { sequence: `\x1b[23~`, expected: { name: 'f11' } },
      { sequence: `\x1b[24~`, expected: { name: 'f12' } },
      { sequence: `\x1b[25~`, expected: { name: 'f13' } },
      { sequence: `\x1b[34~`, expected: { name: 'f20' } },
      // Kitty Extended Function Keys (F13-F35)
      // Kitty の拡張ファンクションキー（F13～F35）。
      { sequence: `\x1b[302u`, expected: { name: 'f13' } },
      { sequence: `\x1b[324u`, expected: { name: 'f35' } },
      // Modifier / Special Keys (Kitty Protocol)
      // Kitty プロトコルの修飾キーと特殊キー。
      { sequence: `\x1b[57358u`, expected: { name: 'capslock' } },
      { sequence: `\x1b[57362u`, expected: { name: 'pausebreak' } },
      // Reverse tabs
      // 逆方向のタブ移動。
      { sequence: `\x1b[Z`, expected: { name: 'tab', shift: true } },
      { sequence: `\x1b[1;2Z`, expected: { name: 'tab', shift: true } },
      { sequence: `\x1bOZ`, expected: { name: 'tab', shift: true } },
      // Legacy Arrows
      // 従来形式の矢印キー。
      {
        sequence: `\x1b[A`,
        expected: {
          name: 'up',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        },
      },
      {
        sequence: `\x1b[B`,
        expected: {
          name: 'down',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        },
      },
      {
        sequence: `\x1b[C`,
        expected: {
          name: 'right',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        },
      },
      {
        sequence: `\x1b[D`,
        expected: {
          name: 'left',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        },
      },

      // Legacy Home/End
      // 従来形式の Home と End。
      {
        sequence: `\x1b[H`,
        expected: {
          name: 'home',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        },
      },
      {
        sequence: `\x1b[F`,
        expected: {
          name: 'end',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        },
      },
      {
        sequence: `\x1b[5H`,
        expected: {
          name: 'home',
          shift: false,
          alt: false,
          ctrl: true,
          cmd: false,
        },
      },
    ])(
      'should recognize sequence "$sequence" as $expected.name',
      async ({ sequence, expected }) => {
        const keyHandler = vi.fn();
        const { result } = await renderHookWithProviders(() =>
          useKeypressContext(),
        );
        act(() => result.current.subscribe(keyHandler));

        act(() => stdin.write(sequence));

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining(expected),
        );
      },
    );
  });

  describe('external editor input lock', () => {
    // A GUI editor leaves the terminal in our hands, so raw mode stays on and
    // Ink keeps draining stdin. Keys have to be dropped in software instead —
    // all of them except the two escape hatches.
    //
    // These drive the provider through `internal_eventEmitter`, the same seam
    // CC Ink's parser feeds in production. The `stdin.write()` + provider-tree
    // harness used elsewhere in this file cannot deliver keys at all: it
    // renders a real Ink app wired to its own stdin, so writes to MockStdin
    // land nowhere (see the `renderHookWithProviders` failures on develop).
    // GUI エディターの使用中も端末はこちらが管理するので、raw モードを保ち、Ink が標準入力を読み続ける。
    // 二つの例外操作を除くすべてのキーをソフトウェア側で破棄する必要がある。
    // テストでは実運用で CC Ink のパーサーが使う internal_eventEmitter を通してプロバイダーを動かす。
    // このファイルの他の箇所で使う stdin.write() とプロバイダーツリーの組み合わせでは、独自の標準入力につながった実際の Ink アプリを描画するため、MockStdin に書き込んでもキーはどこにも届かない。
    // develop における renderHookWithProviders の失敗を参照。
    const openGuiEditor = () =>
      act(() => {
        coreEvents.emit(CoreEvent.ExternalEditorOpening, {
          isTerminal: false,
        });
      });
    const closeGuiEditor = () =>
      act(() => {
        coreEvents.emit(CoreEvent.ExternalEditorClosed, { isTerminal: false });
      });

    const setupGatedTest = async () => {
      const keyHandler = vi.fn();
      const internalEventEmitter = new InkEventEmitter();
      const { result } = await renderHook(() => useKeypressContext(), {
        wrapper: createKeypressWrapper(
          internalEventEmitter,
          stdin,
          mockSetRawMode,
        ),
      });
      act(() => result.current.subscribe(keyHandler));

      return {
        keyHandler,
        press: (event: InputEvent) =>
          act(() => {
            internalEventEmitter.emit('input', event);
          }),
      };
    };

    beforeEach(() => relaunchMock.mockClear());

    afterEach(() => {
      // Never leave the module-level emitter holding a lock for the next test.
      // モジュール単位のエミッターがロックを保持したまま次のテストに進まないようにする。
      coreEvents.emit(CoreEvent.ExternalEditorClosed, { isTerminal: false });
    });

    // Every swallow case first proves the same input DOES arrive unlocked.
    // Without that, a harness that delivers nothing would make the
    // `not.toHaveBeenCalled()` assertions pass vacuously.
    // 入力を遮断する各テストでは、まずロックを解除した状態で同じ入力が確実に届くことを示す。
    // さもないと、何も届けないテスト基盤でも not.toHaveBeenCalled() が無条件に通ってしまう。
    const expectSwallowed = async (event: InputEvent) => {
      const { keyHandler, press } = await setupGatedTest();

      press(event);
      expect(keyHandler).toHaveBeenCalled();

      keyHandler.mockClear();
      openGuiEditor();
      press(event);

      expect(keyHandler).not.toHaveBeenCalled();
    };

    it.each([
      { name: 'a printable key', event: () => createKeyInputEvent('a') },
      {
        name: 'enter',
        event: () => createKeyInputEvent('\r', { name: 'return' }),
      },
      {
        name: 'escape',
        event: () => createKeyInputEvent('\x1b', { name: 'escape' }),
      },
    ])('swallows $name while a GUI editor is open', async ({ event }) =>
      expectSwallowed(event()));

    it('swallows bracketed paste while a GUI editor is open', async () =>
      expectSwallowed(createPastedInputEvent('hello')));

    it('lets the interrupt key through so Ctrl+C still gets the user out', async () => {
      // Reversal of the original design's AC4: the gate now has two exits.
      // 当初の設計の AC4 から変更し、現在は二つの方法でこの制限から抜けられる。
      const { keyHandler, press } = await setupGatedTest();
      openGuiEditor();

      press(createCtrlKeyInputEvent('c'));

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'c', ctrl: true }),
      );
    });

    it('intercepts the relaunch key instead of routing it', async () => {
      // Ctrl+X must never reach a subscriber: it is also bound in the Dialog
      // context, where ExitPlanModeDialog / ToolConfirmationMessage would
      // start a second editor session whose Closed event fails this lock open.
      // Ctrl+X は購読側に渡してはいけない。
      // Dialog コンテキストにも割り当てられているため、ExitPlanModeDialog や ToolConfirmationMessage が二つ目のエディターセッションを開始し、その Closed イベントが入力ロックを解除してしまう。
      const { keyHandler, press } = await setupGatedTest();
      openGuiEditor();

      press(createCtrlKeyInputEvent('x'));

      expect(relaunchMock).toHaveBeenCalledTimes(1);
      expect(keyHandler).not.toHaveBeenCalled();
    });

    it('does not relaunch when no editor holds the prompt', async () => {
      const { keyHandler, press } = await setupGatedTest();

      press(createCtrlKeyInputEvent('x'));

      expect(relaunchMock).not.toHaveBeenCalled();
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'x', ctrl: true }),
      );
    });

    it('delivers keys again once the editor closes', async () => {
      const { keyHandler, press } = await setupGatedTest();
      openGuiEditor();
      press(createKeyInputEvent('a'));
      expect(keyHandler).not.toHaveBeenCalled();

      closeGuiEditor();
      press(createKeyInputEvent('b'));

      expect(keyHandler).toHaveBeenCalledTimes(1);
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ sequence: 'b' }),
      );
    });

    it('does not lock for a terminal editor, which suspends stdin instead', async () => {
      const { keyHandler, press } = await setupGatedTest();

      act(() => {
        coreEvents.emit(CoreEvent.ExternalEditorOpening, { isTerminal: true });
      });
      press(createKeyInputEvent('a'));

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ sequence: 'a' }),
      );
    });

    it('unlocks on an unpaired Closed event', async () => {
      // Boolean, not a refcount: failing open beats wedging input forever.
      // 参照カウントではなく真偽値。
      // 入力を永久に受け付けなくなるより、ロックが外れる方を優先する。
      const { keyHandler, press } = await setupGatedTest();

      closeGuiEditor();
      press(createKeyInputEvent('a'));

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ sequence: 'a' }),
      );
    });
  });

  describe('Numpad support', () => {
    // skip: 现存失败
    it.skip.each([
      {
        sequence: '\x1bOj',
        expected: { name: '*', sequence: '*', insertable: true },
      },
      {
        sequence: '\x1bOk',
        expected: { name: '+', sequence: '+', insertable: true },
      },
      {
        sequence: '\x1bOm',
        expected: { name: '-', sequence: '-', insertable: true },
      },
      {
        sequence: '\x1bOo',
        expected: { name: '/', sequence: '/', insertable: true },
      },
      {
        sequence: '\x1bOp',
        expected: { name: '0', sequence: '0', insertable: true },
      },
      {
        sequence: '\x1bOq',
        expected: { name: '1', sequence: '1', insertable: true },
      },
      {
        sequence: '\x1bOr',
        expected: { name: '2', sequence: '2', insertable: true },
      },
      {
        sequence: '\x1bOs',
        expected: { name: '3', sequence: '3', insertable: true },
      },
      {
        sequence: '\x1bOt',
        expected: { name: '4', sequence: '4', insertable: true },
      },
      {
        sequence: '\x1bOu',
        expected: { name: '5', sequence: '5', insertable: true },
      },
      {
        sequence: '\x1bOv',
        expected: { name: '6', sequence: '6', insertable: true },
      },
      {
        sequence: '\x1bOw',
        expected: { name: '7', sequence: '7', insertable: true },
      },
      {
        sequence: '\x1bOx',
        expected: { name: '8', sequence: '8', insertable: true },
      },
      {
        sequence: '\x1bOy',
        expected: { name: '9', sequence: '9', insertable: true },
      },
      {
        sequence: '\x1bOn',
        expected: { name: '.', sequence: '.', insertable: true },
      },
      // Kitty Numpad Support (CSI-u)
      // Kitty のテンキー対応（CSI-u）。
      {
        sequence: '\x1b[57404u',
        expected: { name: 'numpad5', sequence: '5', insertable: true },
      },
      {
        modifier: 'Ctrl',
        sequence: '\x1b[57404;5u',
        expected: { name: 'numpad5', ctrl: true, insertable: false },
      },
      {
        sequence: '\x1b[57411u',
        expected: { name: 'numpad_multiply', sequence: '*', insertable: true },
      },
    ])(
      'should recognize numpad sequence "$sequence" as $expected.name',
      async ({ sequence, expected }) => {
        const { keyHandler } = await setupKeypressTest();
        act(() => stdin.write(sequence));
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining(expected),
        );
      },
    );
  });

  describe('Double-tap and batching', () => {
    // skip: 现存失败
    it.skip('should emit two delete events for double-tap CSI[3~', async () => {
      const { keyHandler } = await setupKeypressTest();

      act(() => stdin.write(`\x1b[3~`));
      act(() => stdin.write(`\x1b[3~`));

      expect(keyHandler).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          name: 'delete',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        }),
      );
      expect(keyHandler).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          name: 'delete',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        }),
      );
    });

    // skip: 现存失败
    it.skip('should parse two concatenated tilde-coded sequences in one chunk', async () => {
      const { keyHandler } = await setupKeypressTest();

      act(() => stdin.write(`\x1b[3~\x1b[5~`));

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'delete' }),
      );
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'pageup' }),
      );
    });
  });

  describe('Cross-terminal Alt key handling (simulating macOS)', () => {
    let originalPlatform: NodeJS.Platform;

    beforeEach(() => {
      originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', {
        value: 'darwin',
        configurable: true,
      });
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', {
        value: originalPlatform,
        configurable: true,
      });
    });

    // Terminals to test
    // 検証対象の端末。
    const terminals = ['iTerm2', 'Ghostty', 'MacTerminal', 'VSCodeTerminal'];

    // Key mappings: letter -> [keycode, accented character, shift]
    // キーの対応表。
    // 英字から [キーコード、アクセント付き文字、Shift] の組に対応付ける。
    const keys: Record<string, [number, string, boolean]> = {
      b: [98, '\u222B', false],
      f: [102, '\u0192', false],
      m: [109, '\u00B5', false],
      z: [122, '\u03A9', false],
      Z: [122, '\u00B8', true],
    };

    // skip: 现存失败
    it.skip.each(
      terminals.flatMap((terminal) =>
        Object.entries(keys).map(
          ([key, [keycode, accentedChar, shiftValue]]) => {
            if (terminal === 'Ghostty') {
              // Ghostty uses kitty protocol sequences
              // Modifier 3 is Alt, 4 is Shift+Alt
              // Ghostty は Kitty プロトコルのシーケンスを使う。
              // 修飾値 3 は Alt、4 は Shift+Alt。
              const modifier = shiftValue ? 4 : 3;
              return {
                terminal,
                key,
                chunk: `\x1b[${keycode};${modifier}u`,
                expected: {
                  name: key.toLowerCase(),
                  shift: shiftValue,
                  alt: true,
                  ctrl: false,
                  cmd: false,
                },
              };
            } else if (terminal === 'MacTerminal') {
              // Mac Terminal sends ESC + letter
              // Mac のターミナルは ESC に続けて英字を送る。
              const chunk = shiftValue
                ? `\x1b${key.toUpperCase()}`
                : `\x1b${key.toLowerCase()}`;
              return {
                terminal,
                key,
                kitty: false,
                chunk,
                expected: {
                  sequence: chunk,
                  name: key.toLowerCase(),
                  shift: shiftValue,
                  alt: true,
                  ctrl: false,
                  cmd: false,
                },
              };
            } else {
              // iTerm2 and VSCode send accented characters (å, ø, µ, Ω, ¸)
              // iTerm2 と VS Code はアクセント付きの文字（å、ø、µ、Ω、¸）を送る。
              return {
                terminal,
                key,
                chunk: accentedChar,
                expected: {
                  name: key.toLowerCase(),
                  shift: shiftValue,
                  alt: true, // Always expect alt:true after conversion（変換後は常に alt:true を期待する。）
                  ctrl: false,
                  cmd: false,
                  sequence: accentedChar,
                },
              };
            }
          },
        ),
      ),
    )(
      'should handle Alt+$key in $terminal',
      async ({
        chunk,
        expected,
      }: {
        chunk: string;
        expected: Partial<Key>;
      }) => {
        const keyHandler = vi.fn();
        const { result } = await renderHookWithProviders(() =>
          useKeypressContext(),
        );
        act(() => result.current.subscribe(keyHandler));

        act(() => stdin.write(chunk));

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining(expected),
        );
      },
    );
  });

  describe('Backslash key handling', () => {
    // skip: 现存失败
    it.skip('should treat backslash as a regular keystroke', async () => {
      const { keyHandler } = await setupKeypressTest();

      act(() => stdin.write('\\'));

      // Advance timers to trigger the backslash timeout
      // タイマーを進めてバックスラッシュの待機時間を満了させる。
      act(() => {
        vi.runAllTimers();
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          sequence: '\\',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        }),
      );
    });
  });

  // skip: 现存失败
  it.skip('should timeout and flush incomplete kitty sequences after 50ms', async () => {
    const keyHandler = vi.fn();
    const { result } = await renderHookWithProviders(() =>
      useKeypressContext(),
    );

    act(() => result.current.subscribe(keyHandler));

    act(() => stdin.write(INCOMPLETE_KITTY_SEQUENCE));

    // Should not broadcast immediately
    // すぐには通知しないこと。
    expect(keyHandler).not.toHaveBeenCalled();

    // Advance time just before timeout
    // タイムアウトの直前まで時間を進める。
    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    act(() => vi.advanceTimersByTime(ESC_TIMEOUT - 5));

    // Still shouldn't broadcast
    // この時点でも通知しないこと。
    expect(keyHandler).not.toHaveBeenCalled();

    // Advance past timeout
    // タイムアウトを過ぎるまで時間を進める。
    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    act(() => vi.advanceTimersByTime(10));

    // Should now broadcast the incomplete sequence as regular input
    // ここで未完のシーケンスが通常の入力として通知されること。
    expect(keyHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'undefined',
        sequence: INCOMPLETE_KITTY_SEQUENCE,
        shift: false,
        alt: false,
        ctrl: false,
        cmd: false,
      }),
    );
  });

  // skip: 现存失败
  it.skip('should immediately flush non-kitty CSI sequences', async () => {
    const keyHandler = vi.fn();
    const { result } = await renderHookWithProviders(() =>
      useKeypressContext(),
    );

    act(() => result.current.subscribe(keyHandler));

    // Send a CSI sequence that doesn't match kitty patterns
    // ESC[m is SGR reset, not a kitty sequence
    // Kitty のパターンに一致しない CSI シーケンスを送る。
    // ESC[m は SGR のリセットであり、Kitty のシーケンスには該当しない。
    act(() => stdin.write('\x1b[m'));

    // Should broadcast immediately as it's not a valid kitty pattern
    // 有効な Kitty のパターンではないため、すぐに通知すること。
    expect(keyHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        sequence: '\x1b[m',
        shift: false,
        alt: false,
        ctrl: false,
        cmd: false,
      }),
    );
  });

  // skip: 现存失败
  it.skip('should parse valid kitty sequences immediately when complete', async () => {
    const keyHandler = vi.fn();
    const { result } = await renderHookWithProviders(() =>
      useKeypressContext(),
    );

    act(() => result.current.subscribe(keyHandler));

    // Send complete kitty sequence for Ctrl+A
    // Ctrl+A を表す完全な Kitty シーケンスを送る。
    act(() => stdin.write('\x1b[97;5u'));

    // Should parse and broadcast immediately
    // 解析してすぐに通知すること。
    expect(keyHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'a',
        ctrl: true,
      }),
    );
  });

  // skip: 现存失败
  it.skip('should handle batched kitty sequences correctly', async () => {
    const keyHandler = vi.fn();
    const { result } = await renderHookWithProviders(() =>
      useKeypressContext(),
    );

    act(() => result.current.subscribe(keyHandler));

    // Send Ctrl+a followed by Ctrl+b
    // Ctrl+a に続いて Ctrl+b を送る。
    act(() => stdin.write('\x1b[97;5u\x1b[98;5u'));

    // Should parse both sequences
    // 両方のシーケンスを解析すること。
    expect(keyHandler).toHaveBeenCalledTimes(2);
    expect(keyHandler).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        name: 'a',
        ctrl: true,
      }),
    );
    expect(keyHandler).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        name: 'b',
        ctrl: true,
      }),
    );
  });

  // skip: 现存失败
  it.skip('should handle mixed valid and invalid sequences', async () => {
    const keyHandler = vi.fn();
    const { result } = await renderHookWithProviders(() =>
      useKeypressContext(),
    );

    act(() => result.current.subscribe(keyHandler));

    // Send valid kitty sequence followed by invalid CSI
    // Valid enter, then invalid sequence
    // 正しい Kitty シーケンスに続いて不正な CSI を送る。
    // 最初は有効な Enter、次は不正なシーケンス。
    act(() => stdin.write('\x1b[13u\x1b[!'));

    // Should parse valid sequence and flush invalid immediately
    // 正しいシーケンスを解析し、不正な部分はすぐにバッファから送り出すこと。
    expect(keyHandler).toHaveBeenCalledTimes(2);
    expect(keyHandler).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        name: 'enter',
      }),
    );
    expect(keyHandler).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sequence: '\x1b[!',
      }),
    );
  });

  // skip: 现存失败
  it.skip.each([1, ESC_TIMEOUT - 1])(
    'should handle sequences arriving character by character with %s ms delay',
    async (delay) => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      // Send kitty sequence character by character
      // Kitty シーケンスを 1 文字ずつ送る。
      for (const char of '\x1b[27u') {
        act(() => stdin.write(char));
        // Advance time but not enough to timeout
        // タイムアウトに達しない範囲で時間を進める。
        vi.advanceTimersByTime(delay);
      }

      // Should parse once complete
      // シーケンスが揃ったら解析すること。
      await waitFor(() => {
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            name: 'escape',
          }),
        );
      });
    },
  );

  // skip: 现存失败
  it.skip('should reset timeout when new input arrives', async () => {
    const keyHandler = vi.fn();
    const { result } = await renderHookWithProviders(() =>
      useKeypressContext(),
    );

    act(() => result.current.subscribe(keyHandler));

    // Start incomplete sequence
    // 未完のシーケンスを送り始める。
    act(() => stdin.write('\x1b[97;13'));

    // Advance time partway
    // 途中まで時間を進める。
    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    act(() => vi.advanceTimersByTime(30));

    // Add more to sequence
    // シーケンスの続きを追加する。
    act(() => stdin.write('5'));

    // Advance time from the first timeout point
    // 最初のタイムアウトの基準時刻から時間を進める。
    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    act(() => vi.advanceTimersByTime(25));

    // Should not have timed out yet (timeout restarted)
    // 待機時間がリセットされたため、まだタイムアウトしていないこと。
    expect(keyHandler).not.toHaveBeenCalled();

    // Complete the sequence
    // シーケンスの残りを送り、完成させる。
    act(() => stdin.write('u'));

    // Should now parse as complete enter key
    // 完全な Enter キーとして解析されること。
    expect(keyHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'a',
      }),
    );
  });

  describe('SGR Mouse Handling', () => {
    it('should ignore SGR mouse sequences', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      // Send various SGR mouse sequences
      // さまざまな SGR マウスシーケンスを送る。
      act(() => {
        stdin.write('\x1b[<0;10;20M'); // Mouse press（マウスボタンを押す。）
        stdin.write('\x1b[<0;10;20m'); // Mouse release（マウスボタンを放す。）
        stdin.write('\x1b[<32;30;40M'); // Mouse drag（マウスでドラッグする。）
        stdin.write('\x1b[<64;5;5M'); // Scroll up（上にスクロールする。）
      });

      // Should not broadcast any of these as keystrokes
      // いずれもキー入力として通知しないこと。
      expect(keyHandler).not.toHaveBeenCalled();
    });

    // skip: 现存失败
    it.skip('should handle mixed SGR mouse and key sequences', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      // Send mouse event then a key press
      // マウスイベントに続けてキー入力を送る。
      act(() => {
        stdin.write('\x1b[<0;10;20M');
        stdin.write('a');
      });

      // Should only broadcast 'a'
      // 通知されるのは「a」だけ。
      expect(keyHandler).toHaveBeenCalledTimes(1);
      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'a',
          sequence: 'a',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        }),
      );
    });

    it('should ignore X11 mouse sequences', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      // Send X11 mouse sequence: ESC [ M followed by 3 bytes
      // Space is 32. 32+0=32 (button 0), 32+33=65 ('A', col 33), 32+34=66 ('B', row 34)
      // X11 のマウスシーケンスを送る。
      // ESC [ M に 3 バイトが続く。
      // 空白は 32。
      // 32+0=32 はボタン 0、32+33=65 は A（列 33）、32+34=66 は B（行 34）を表す。
      const x11Seq = '\x1b[M AB';

      act(() => stdin.write(x11Seq));

      // Should not broadcast as keystrokes
      // キー入力としては通知しないこと。
      expect(keyHandler).not.toHaveBeenCalled();
    });

    it('should not flush slow SGR mouse sequences as garbage', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      // Send start of SGR sequence
      // SGR シーケンスの先頭部分を送る。
      act(() => stdin.write('\x1b[<'));

      // Advance time past the normal kitty timeout (50ms)
      // Kitty の通常のタイムアウト（50 ミリ秒）を過ぎるまで時間を進める。
      // eslint-disable-next-line @typescript-eslint/no-floating-promises
      act(() => vi.advanceTimersByTime(ESC_TIMEOUT + 10));

      // Send the rest
      // 残りを送る。
      act(() => stdin.write('0;37;25M'));

      // Should NOT have flushed the prefix as garbage, and should have consumed the whole thing
      // 先頭部分が不要データとして送り出されず、シーケンス全体が消費されたこと。
      expect(keyHandler).not.toHaveBeenCalled();
    });

    // skip: 现存失败
    it.skip('should ignore specific SGR mouse sequence sandwiched between keystrokes', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );

      act(() => result.current.subscribe(keyHandler));

      act(() => {
        stdin.write('H');
        stdin.write('\x1b[<64;96;8M');
        stdin.write('I');
      });

      expect(keyHandler).toHaveBeenCalledTimes(2);
      expect(keyHandler).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ name: 'h', sequence: 'H', shift: true }),
      );
      expect(keyHandler).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ name: 'i', sequence: 'I', shift: true }),
      );
    });
  });

  describe('Ignored Sequences', () => {
    // skip: 现存失败
    it.skip.each([
      { name: 'Focus In', sequence: '\x1b[I' },
      { name: 'Focus Out', sequence: '\x1b[O' },
      { name: 'SGR Mouse Release', sequence: '\u001b[<0;44;18m' },
      { name: 'something mouse', sequence: '\u001b[<0;53;19M' },
      { name: 'another mouse', sequence: '\u001b[<0;29;19m' },
    ])('should ignore $name sequence', async ({ sequence }) => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );
      act(() => result.current.subscribe(keyHandler));

      for (const char of sequence) {
        act(() => stdin.write(char));

        // eslint-disable-next-line @typescript-eslint/no-floating-promises
        act(() => vi.advanceTimersByTime(0));
      }

      act(() => stdin.write('HI'));

      expect(keyHandler).toHaveBeenCalledTimes(2);
      expect(keyHandler).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ name: 'h', sequence: 'H', shift: true }),
      );
      expect(keyHandler).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ name: 'i', sequence: 'I', shift: true }),
      );
    });

    // skip: 现存失败
    it.skip('should handle F12', async () => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );
      act(() => result.current.subscribe(keyHandler));

      act(() => {
        stdin.write('\u001b[24~');
      });

      expect(keyHandler).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'f12',
          sequence: '\u001b[24~',
          shift: false,
          alt: false,
          ctrl: false,
          cmd: false,
        }),
      );
    });
  });

  describe('Individual Character Input', () => {
    // skip: 现存失败
    it.skip.each([
      'abc', // ASCII character（ASCII 文字。）
      '你好', // Chinese characters（中国語の文字。）
      'こんにちは', // Japanese characters（日本語の文字。）
      '안녕하세요', // Korean characters（韓国語の文字。）
      'A你B好C', // Mixed characters（複数種類の文字の混在。）
    ])('should correctly handle string "%s"', async (inputString) => {
      const keyHandler = vi.fn();
      const { result } = await renderHookWithProviders(() =>
        useKeypressContext(),
      );
      act(() => result.current.subscribe(keyHandler));

      act(() => stdin.write(inputString));

      expect(keyHandler).toHaveBeenCalledTimes(inputString.length);
      for (const char of inputString) {
        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({ sequence: char, name: char.toLowerCase() }),
        );
      }
    });
  });

  describe('Greek support', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // skip: 现存失败
    it.skip.each([
      {
        lang: 'en_US.UTF-8',
        expected: { name: 'z', alt: true, insertable: false },
        desc: 'non-Greek locale (Option+z)',
      },
      {
        lang: 'el_GR.UTF-8',
        expected: { name: '', insertable: true },
        desc: 'Greek LANG',
      },
      {
        lcAll: 'el_GR.UTF-8',
        expected: { name: '', insertable: true },
        desc: 'Greek LC_ALL',
      },
      {
        lang: 'en_US.UTF-8',
        lcAll: 'el_GR.UTF-8',
        expected: { name: '', insertable: true },
        desc: 'LC_ALL overriding non-Greek LANG',
      },
      {
        lang: 'el_GR.UTF-8',
        char: '\u00B8',
        expected: { name: 'z', alt: true, shift: true },
        desc: 'Cedilla (\u00B8) in Greek locale (should be Option+Shift+z)',
      },
    ])(
      'should handle $char correctly in $desc',
      async ({ lang, lcAll, char = '\u03A9', expected }) => {
        if (lang) vi.stubEnv('LANG', lang);
        if (lcAll) vi.stubEnv('LC_ALL', lcAll);

        const { keyHandler } = await setupKeypressTest();

        act(() => stdin.write(char));

        expect(keyHandler).toHaveBeenCalledWith(
          expect.objectContaining({
            ...expected,
            sequence: char,
          }),
        );
      },
    );
  });
});
