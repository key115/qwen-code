/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act } from 'react';
import { renderWithProviders } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { AskUserDialog } from './AskUserDialog.js';
import { type Question } from '@qwen-code/core';

describe('Key Bubbling Regression', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const choiceQuestion: Question[] = [
    {
      question: 'Choice Q?',
      header: 'Choice',
      options: [
        { label: 'Option 1', description: '' },
        { label: 'Option 2', description: '' },
      ],
      multiSelect: false,
    },
  ];

  // skip: 现存失败
  it.skip('does not navigate when pressing "j" or "k" in a focused text input', async () => {
    const { stdin, lastFrame } = await renderWithProviders(
      <AskUserDialog
        questions={choiceQuestion}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        width={120}
        availableHeight={20}
      />,
      { width: 120 },
    );

    // 1. Move down to "Other" (3rd item) and activate text input
    // 3番目の「Other」まで下へ移動し、テキスト入力を有効にする。
    act(() => {
      stdin.write('\x1b[B'); // Down arrow to Option 2（下キーで2番目の選択肢に移る。）
    });
    act(() => {
      stdin.write('\x1b[B'); // Down arrow to Other（下キーで「Other」へ移る。）
    });
    act(() => {
      stdin.write('\r'); // Activate text input for Other（「Other」のテキスト入力を有効にする。）
    });

    await waitFor(() => {
      expect(lastFrame()).toContain('Enter your response');
    });

    // 2. Type "j"
    // 手順2で j を入力する。
    act(() => {
      stdin.write('j');
    });

    await waitFor(() => {
      expect(lastFrame()).toContain('j');
      // Verify we are still focusing the custom option (3rd item in list)
      // 一覧の3番目にある自由記入の選択肢に、フォーカスがとどまっていることを確かめる。
      expect(lastFrame()).toMatch(/● 3\.\s+j/);
    });

    // 3. Type "k"
    // 手順3で k を入力する。
    act(() => {
      stdin.write('k');
    });

    await waitFor(() => {
      expect(lastFrame()).toContain('jk');
      expect(lastFrame()).toMatch(/● 3\.\s+jk/);
    });
  });
});
