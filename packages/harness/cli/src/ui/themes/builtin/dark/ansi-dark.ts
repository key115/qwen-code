/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ansiTheme, Theme } from '../../theme.js';

export const ANSI: Theme = new Theme(
  'ANSI',
  'ansi',
  {
    hljs: {
      display: 'block',
      overflowX: 'auto',
      padding: '0.5em',
      background: '',
      color: '',
    },
    'hljs-keyword': {
      color: 'blue', // Mapped from #569CD6 （#569CD6 に対応する色）
    },
    'hljs-literal': {
      color: 'blue', // Mapped from #569CD6 （#569CD6 に対応する色）
    },
    'hljs-symbol': {
      color: 'blue', // Mapped from #569CD6 （#569CD6 に対応する色）
    },
    'hljs-name': {
      color: 'blue', // Mapped from #569CD6 （#569CD6 に対応する色）
    },
    'hljs-link': {
      color: 'blue', // Mapped from #569CD6 （#569CD6 に対応する色）
      // textDecoration is ignored by Theme class
      // Theme クラスは textDecoration を使わない。
    },
    'hljs-built_in': {
      color: 'cyan', // Mapped from #4EC9B0（#4EC9B0 から対応付けた色。）
    },
    'hljs-type': {
      color: 'cyan', // Mapped from #4EC9B0（#4EC9B0 から対応付けた色。）
    },
    'hljs-number': {
      color: 'green', // Mapped from #B8D7A3（#B8D7A3 から対応付けた色。）
    },
    'hljs-class': {
      color: 'green', // Mapped from #B8D7A3（#B8D7A3 から対応付けた色。）
    },
    'hljs-string': {
      color: 'yellow', // Mapped from #D69D85（#D69D85 から対応付けた色。）
    },
    'hljs-meta-string': {
      color: 'yellow', // Mapped from #D69D85（#D69D85 から対応付けた色。）
    },
    'hljs-regexp': {
      color: 'red', // Mapped from #9A5334（#9A5334 から対応付けた色。）
    },
    'hljs-template-tag': {
      color: 'red', // Mapped from #9A5334（#9A5334 から対応付けた色。）
    },
    'hljs-subst': {
      color: '',
    },
    'hljs-function': {
      color: '',
    },
    'hljs-title': {
      color: '',
    },
    'hljs-params': {
      color: '',
    },
    'hljs-formula': {
      color: '',
    },
    'hljs-comment': {
      color: 'green', // Mapped from #57A64A（#57A64A から対応付けた色。）
      // fontStyle is ignored by Theme class
      // Theme クラスは fontStyle を使わない。
    },
    'hljs-quote': {
      color: 'green', // Mapped from #57A64A（#57A64A から対応付けた色。）
      // fontStyle is ignored by Theme class
      // Theme クラスは fontStyle を使わない。
    },
    'hljs-doctag': {
      color: 'green', // Mapped from #608B4E（#608B4E から対応付けた色。）
    },
    'hljs-meta': {
      color: 'gray', // Mapped from #9B9B9B（#9B9B9B から対応付けた色。）
    },
    'hljs-meta-keyword': {
      color: 'gray', // Mapped from #9B9B9B（#9B9B9B から対応付けた色。）
    },
    'hljs-tag': {
      color: 'gray', // Mapped from #9B9B9B（#9B9B9B から対応付けた色。）
    },
    'hljs-variable': {
      color: 'magenta', // Mapped from #BD63C5（#BD63C5 から対応付けた色。）
    },
    'hljs-template-variable': {
      color: 'magenta', // Mapped from #BD63C5（#BD63C5 から対応付けた色。）
    },
    'hljs-attr': {
      color: 'bluebright', // Mapped from #9CDCFE（#9CDCFE から対応付けた色。）
    },
    'hljs-attribute': {
      color: 'bluebright', // Mapped from #9CDCFE（#9CDCFE から対応付けた色。）
    },
    'hljs-builtin-name': {
      color: 'bluebright', // Mapped from #9CDCFE（#9CDCFE から対応付けた色。）
    },
    'hljs-section': {
      color: 'yellow', // Mapped from gold（gold から対応付けた色。）
    },
    'hljs-emphasis': {
      // fontStyle is ignored by Theme class
      // Theme クラスは fontStyle を使わない。
    },
    'hljs-strong': {
      // fontWeight is ignored by Theme class
      // Theme クラスは fontWeight を使わない。
    },
    'hljs-bullet': {
      color: 'yellow', // Mapped from #D7BA7D （#D7BA7D に対応する色）
    },
    'hljs-selector-tag': {
      color: 'yellow', // Mapped from #D7BA7D （#D7BA7D に対応する色）
    },
    'hljs-selector-id': {
      color: 'yellow', // Mapped from #D7BA7D （#D7BA7D に対応する色）
    },
    'hljs-selector-class': {
      color: 'yellow', // Mapped from #D7BA7D （#D7BA7D に対応する色）
    },
    'hljs-selector-attr': {
      color: 'yellow', // Mapped from #D7BA7D （#D7BA7D に対応する色）
    },
    'hljs-selector-pseudo': {
      color: 'yellow', // Mapped from #D7BA7D （#D7BA7D に対応する色）
    },
  },
  ansiTheme,
);
