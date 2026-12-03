// 【補足】このファイルの役割: TUI（ターミナル UI）の出力として記録された生の ANSI バイト列を
// 1 文字ずつ走査し、「画面全消去の回数」「行消去の回数」「DEC 2026（同期出力）の開始/終了の対応」
// 「OSC 697 イベントマーカーが同期区間内に出たか」などの数値メトリクスを集計する。
// ちらつき（flicker）の原因になる全画面クリアや、同期出力で囲まれていない描画を機械的に検出するのが目的。
// 呼び出し元: scripts/tui-parity/runner.mjs（ベース/修正版 CLI のキャプチャを比較してしきい値判定）、
// scripts/tui-parity/self-test.mjs、テストは scripts/tui-parity/test/ansi-metrics.test.mjs。
// 用語メモ: CSI = ESC [ で始まる制御シーケンス、OSC = ESC ] で始まる OS コマンド、
// SGR = 文字色・装飾の変更（CSI ... m）、RIS = ESC c（端末の完全リセット）。

// 【補足】カーソル移動を表す CSI の終端文字（A=上, B=下, C=右, D=左, E/F=次/前の行頭,
// G=列指定, H/f=位置指定, d=行指定）。cursorMoves の集計に使う。
const CURSOR_MOVES = new Set([
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'd',
  'f',
]);

// 【補足】raw（UTF-8 文字列として読んだキャプチャ全体）を解析してメトリクスオブジェクトを返す。
// 戻り値 m の主な項目:
// - fullScreenClears: CSI 2J / CSI 3J / RIS による全画面消去の回数（ちらつきの主因）
// - partialScreenErases: CSI 0J / 1J など画面の一部だけを消す操作
// - lineErases: CSI K（行消去）の種類別回数
// - dec2026: CSI ?2026h（同期出力開始）/ CSI ?2026l（終了）の回数と、対応が取れなかった数
// - events: OSC 697 マーカー（描画イベント）の総数・重複・同期区間内（covered）/外（unwrapped）の数
export function analyzeAnsi(raw) {
  const m = {
    bytes: Buffer.byteLength(raw, 'utf8'),
    printableChars: 0,
    controlChars: { cr: 0, lf: 0, bs: 0, tab: 0, bel: 0, other: 0 },
    sequences: { csi: 0, osc: 0, otherEsc: 0 },
    fullScreenClears: { csi2J: 0, csi3J: 0, ris: 0, total: 0 },
    partialScreenErases: 0,
    lineErases: { toEnd: 0, toStart: 0, whole: 0, total: 0 },
    dec2026: { begin: 0, end: 0, unbalanced: 0 },
    events: {
      markersPresent: false,
      total: 0,
      unique: 0,
      duplicates: 0,
      covered: 0,
      unwrapped: 0,
    },
    cursorMoves: 0,
    sgrChanges: 0,
  };

  // 【補足】seenEvents は「id + seq」の組を覚えて重複イベントを数えるため。
  // syncDepth は DEC 2026 の入れ子の深さ。0 より大きい間は「同期出力の区間内」とみなす。
  const seenEvents = new Set();
  let syncDepth = 0;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    // 【補足】ESC（\x1b）以外の 1 文字: 制御文字なら種類別に数え、それ以外は表示可能文字として数える。
    if (ch !== '\x1b') {
      if (ch === '\r') m.controlChars.cr += 1;
      else if (ch === '\n') m.controlChars.lf += 1;
      else if (ch === '\b') m.controlChars.bs += 1;
      else if (ch === '\t') m.controlChars.tab += 1;
      else if (ch === '\x07') m.controlChars.bel += 1;
      else if (ch < ' ') m.controlChars.other += 1;
      else m.printableChars += 1;
      i += 1;
      continue;
    }

    const next = raw[i + 1];
    if (next === undefined) {
      m.sequences.otherEsc += 1;
      i += 1;
      continue;
    }

    // 【補足】CSI シーケンスの解析。形式は ESC [ <private 接頭辞 <=>?> <数値;数値...> <中間バイト> <終端文字>。
    // 例: "\x1b[?2026h" → priv='?', params=[2026], final='h'。終端文字（final）で操作の種類を判定する。
    if (next === '[') {
      m.sequences.csi += 1;
      let j = i + 2;
      let priv = '';
      while (j < raw.length && raw[j] >= '<' && raw[j] <= '?') {
        priv += raw[j];
        j += 1;
      }
      const paramStart = j;
      while (
        j < raw.length &&
        ((raw[j] >= '0' && raw[j] <= '9') || raw[j] === ';')
      ) {
        j += 1;
      }
      const paramText = raw.slice(paramStart, j);
      while (j < raw.length && raw[j] >= ' ' && raw[j] <= '/') {
        j += 1;
      }
      const final = j < raw.length ? raw[j] : '';
      j += 1;
      i = j;
      const params =
        paramText === ''
          ? []
          : paramText.split(';').map((part) => {
              const n = Number.parseInt(part, 10);
              return Number.isNaN(n) ? 0 : n;
            });
      const p0 = params.length > 0 ? params[0] : 0;

      // 【補足】J = 画面消去（2/3 は全画面、それ以外は部分）、K = 行消去（0/省略=行末まで, 1=行頭まで, 2=行全体）、
      // ?2026h/l = 同期出力の開始/終了。終了が開始より多い場合は unbalanced に数える。
      if (final === 'J') {
        if (p0 === 2) m.fullScreenClears.csi2J += 1;
        else if (p0 === 3) m.fullScreenClears.csi3J += 1;
        else m.partialScreenErases += 1;
      } else if (final === 'K') {
        if (p0 === 1) m.lineErases.toStart += 1;
        else if (p0 === 2) m.lineErases.whole += 1;
        else m.lineErases.toEnd += 1;
        m.lineErases.total += 1;
      } else if (
        (final === 'h' || final === 'l') &&
        priv === '?' &&
        params.includes(2026)
      ) {
        if (final === 'h') {
          m.dec2026.begin += 1;
          syncDepth += 1;
        } else {
          m.dec2026.end += 1;
          if (syncDepth > 0) syncDepth -= 1;
          else m.dec2026.unbalanced += 1;
        }
      } else if (CURSOR_MOVES.has(final)) {
        m.cursorMoves += 1;
      } else if (final === 'm') {
        m.sgrChanges += 1;
      }
      continue;
    }

    // 【補足】OSC シーケンスの解析。ペイロードは BEL（\x07）または ST（ESC \\）で終わる。
    if (next === ']') {
      m.sequences.osc += 1;
      let j = i + 2;
      let payload = '';
      while (j < raw.length) {
        if (raw[j] === '\x07') {
          j += 1;
          break;
        }
        if (raw[j] === '\x1b' && raw[j + 1] === '\\') {
          j += 2;
          break;
        }
        payload += raw[j];
        j += 1;
      }
      i = j;
      // Private namespace OSC 697;id;seq marks one live-output event. Each
      // occurrence is classified by whether it landed inside an active DEC
      // 2026 sync interval, so coverage is measured per event, not inferred
      // from begin/end counts.
      //
      // 日本語
      // 独自名前空間の OSC 697;id;seq は、ライブ出力のイベント 1 件を示すマーカー。
      // 出現するたびに「DEC 2026 の同期区間が有効な最中に出たか」で分類するので、
      // 同期で囲まれた割合（coverage）は begin/end の回数から推測するのではなく、イベント単位で実測される。
      if (payload.startsWith('697;')) {
        const body = payload.slice(4);
        const sep = body.indexOf(';');
        const id = sep === -1 ? body : body.slice(0, sep);
        const seq = sep === -1 ? '' : body.slice(sep + 1);
        m.events.total += 1;
        if (syncDepth > 0) m.events.covered += 1;
        else m.events.unwrapped += 1;
        const key = `${id}\u0000${seq}`;
        if (seenEvents.has(key)) m.events.duplicates += 1;
        else seenEvents.add(key);
      }
      continue;
    }

    // 【補足】ESC c は RIS（端末の完全リセット）で、画面も消えるため全画面消去として数える。
    if (next === 'c') {
      m.fullScreenClears.ris += 1;
      i += 2;
      continue;
    }

    m.sequences.otherEsc += 1;
    i += 2;
  }

  // 【補足】最後まで閉じられなかった同期区間（begin のみで end が無い）も unbalanced に加算する。
  m.dec2026.unbalanced += syncDepth;
  m.fullScreenClears.total =
    m.fullScreenClears.csi2J +
    m.fullScreenClears.csi3J +
    m.fullScreenClears.ris;
  m.events.unique = seenEvents.size;
  m.events.markersPresent = m.events.total > 0;
  return m;
}
