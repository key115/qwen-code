/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: DescriptiveRadioButtonSelect（タイトル＋説明文の 2 行で各選択肢を表示する
// ラジオボタン形式の選択 UI）の描画をテストする。キー操作などの選択ロジックは共通土台の
// BaseSelectionList（BaseSelectionList.test.tsx で検証）に任せているため、ここでは見た目
// （スナップショット、空の説明行を出さないこと、ReactNode の説明文）だけを確認する。
import { Text } from 'ink';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderWithProviders } from '../../../test-utils/render.js';
import {
  DescriptiveRadioButtonSelect,
  type DescriptiveRadioSelectItem,
  type DescriptiveRadioButtonSelectProps,
} from './DescriptiveRadioButtonSelect.js';

// 【補足】BaseSelectionList は本物をそのまま描画しつつ vi.fn() で包み、渡された props を
// 後から検査できるようにする部分モック（importOriginal で元のモジュールを取得）。
vi.mock('./BaseSelectionList.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./BaseSelectionList.js')>();
  return {
    ...actual,
    BaseSelectionList: vi.fn(({ children, ...props }) => (
      <actual.BaseSelectionList {...props}>{children}</actual.BaseSelectionList>
    )),
  };
});

// 【補足】テーマ色を固定の文字列に差し替え、実行環境のテーマ設定でスナップショットが変わらないようにする。
vi.mock('../../semantic-colors.js', () => ({
  theme: {
    text: {
      primary: 'COLOR_PRIMARY',
      secondary: 'COLOR_SECONDARY',
    },
    status: {
      success: 'COLOR_SUCCESS',
    },
  },
}));

describe('DescriptiveRadioButtonSelect', () => {
  const mockOnSelect = vi.fn();
  const mockOnHighlight = vi.fn();

  const ITEMS: Array<DescriptiveRadioSelectItem<string>> = [
    {
      title: 'Foo Title',
      description: 'This is Foo.',
      value: 'foo',
      key: 'foo',
    },
    {
      title: 'Bar Title',
      description: 'This is Bar.',
      value: 'bar',
      key: 'bar',
    },
    {
      title: 'Baz Title',
      description: 'This is Baz.',
      value: 'baz',
      disabled: true,
      key: 'baz',
    },
  ];

  // 【補足】既定 props（ITEMS と onSelect）に、テストごとの上書き props をマージして描画するヘルパー。
  // Partial<T> は T の全プロパティを省略可能にした型（Java にはない TypeScript のユーティリティ型）。
  const renderComponent = (
    props: Partial<DescriptiveRadioButtonSelectProps<string>> = {},
  ) => {
    const defaultProps: DescriptiveRadioButtonSelectProps<string> = {
      items: ITEMS,
      onSelect: mockOnSelect,
      ...props,
    };
    return renderWithProviders(
      <DescriptiveRadioButtonSelect {...defaultProps} />,
    );
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should render correctly with default props', () => {
    const { lastFrame } = renderComponent();
    expect(lastFrame()).toMatchSnapshot();
  });

  it('should render correctly with custom props', () => {
    const { lastFrame } = renderComponent({
      initialIndex: 1,
      isFocused: false,
      showScrollArrows: true,
      maxItemsToShow: 5,
      showNumbers: true,
      onHighlight: mockOnHighlight,
    });
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】説明が空文字や空白だけの項目では説明行を出力しない（余計な空行で一覧が間延びしないため）。
  // 先頭の「›」はフォーカス中（ハイライト）の項目を示すマーカー。
  it('does not render empty description rows', () => {
    const { lastFrame } = renderComponent({
      items: [
        {
          title: 'Foo Title',
          description: '',
          value: 'foo',
          key: 'foo',
        },
        {
          title: 'Bar Title',
          description: '   ',
          value: 'bar',
          key: 'bar',
        },
      ],
    });

    expect(lastFrame()).toBe('› Foo Title\n  Bar Title');
  });

  // 【補足】description には文字列だけでなく Ink の <Text> などの ReactNode も渡せることを確認する。
  it('renders a non-string (ReactNode) description', () => {
    const { lastFrame } = renderComponent({
      items: [
        {
          title: 'Foo Title',
          description: <Text>Custom node description</Text>,
          value: 'foo',
          key: 'foo',
        },
      ],
    });

    expect(lastFrame()).toBe('› Foo Title\n  Custom node description');
  });
});
