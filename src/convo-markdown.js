// 会話ビュー: メッセージ本文の Markdown を構造トークンに変換する純粋パーサ。
// DOM 化はレンダラー側（renderer.js の convoBody）が createElement/textContent で行い、
// innerHTML を使わないことで transcript 由来のテキストを安全に描画する。
// 対応は会話で頻出のサブセットに絞る（見出し・強調・コード・リスト・引用・表・罫線・リンク）。
// `_` 系の強調は snake_case 識別子の誤爆が多いので対応しない。
(function (root) {
  const LINK_HREF = 'mimiterm:\\/\\/tab\\/[A-Za-z0-9-]+|https?:\\/\\/[^\\s)]+';
  // 裸 URL は従来の convoBody と同じ終端文字（閉じ括弧・鉤括弧など）で切る
  const AUTO_HREF = 'mimiterm:\\/\\/tab\\/[A-Za-z0-9-]+|https?:\\/\\/[^\\s)」】>]+';

  // 同じ位置でマッチしたときは配列順が優先（コード > 太字 > 斜体 > 打ち消し > リンク > 裸URL）
  const INLINE = [
    { type: 'code', re: /`([^`\n]+)`/ },
    { type: 'strong', re: /\*\*(\S(?:[^\n]*?\S)?)\*\*/ },
    { type: 'em', re: /\*(\S(?:[^*\n]*\S)?)\*/ },
    { type: 'del', re: /~~(\S(?:[^~\n]*\S)?)~~/ },
    { type: 'link', re: new RegExp('\\[([^\\]\\n]*)\\]\\((' + LINK_HREF + ')\\)') },
    { type: 'auto', re: new RegExp('(' + AUTO_HREF + ')') },
  ];

  // 1行ぶんのテキストをインライントークン列へ。strong/em/del の中身は再帰で展開する
  function parseInline(text) {
    const out = [];
    let rest = String(text == null ? '' : text);
    while (rest) {
      let best = null;
      for (const p of INLINE) {
        const m = p.re.exec(rest);
        if (m && (!best || m.index < best.m.index)) best = { p, m };
      }
      if (!best) break;
      const { p, m } = best;
      if (m.index > 0) out.push({ type: 'text', text: rest.slice(0, m.index) });
      if (p.type === 'code') out.push({ type: 'code', text: m[1] });
      else if (p.type === 'link') out.push({ type: 'link', href: m[2], label: m[1] || m[2] });
      else if (p.type === 'auto') out.push({ type: 'link', href: m[1], label: m[1] });
      else out.push({ type: p.type, children: parseInline(m[1]) });
      rest = rest.slice(m.index + m[0].length);
    }
    if (rest) out.push({ type: 'text', text: rest });
    return out;
  }

  const FENCE_OPEN_RE = /^\s*```\s*([^\s`]*)\s*$/;
  const FENCE_CLOSE_RE = /^\s*```\s*$/;
  const HEADING_RE = /^(#{1,6})\s+(.*)$/;
  const HR_RE = /^\s*([-*_])\s*(?:\1\s*){2,}$/;
  const BULLET_RE = /^(\s*)[-*+]\s+(.*)$/;
  const ORDERED_RE = /^(\s*)(\d{1,3})[.)]\s+(.*)$/;
  const QUOTE_RE = /^\s*>\s?(.*)$/;

  // 表の区切り行（|---|:---:| など）。通常の文に `|` が混ざっただけでは表にしない
  function isTableSep(line) {
    return /^[\s|:-]+$/.test(line) && line.includes('-') && line.includes('|');
  }

  function splitCells(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((c) => c.trim());
  }

  // 本文全体をブロックトークン列へ。空行で段落を区切り、段落内の改行は保持する
  function parseMarkdown(text) {
    const lines = String(text == null ? '' : text).split('\n');
    const blocks = [];
    let para = null;
    const flush = () => {
      if (para) {
        blocks.push(para);
        para = null;
      }
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fence = FENCE_OPEN_RE.exec(line);
      if (fence) {
        flush();
        const buf = [];
        let j = i + 1;
        for (; j < lines.length; j++) {
          if (FENCE_CLOSE_RE.test(lines[j])) break;
          buf.push(lines[j]);
        }
        blocks.push({ type: 'code', lang: fence[1] || '', text: buf.join('\n') });
        i = j; // 閉じフェンス（無ければ最終行）まで消費
        continue;
      }
      if (!line.trim()) {
        flush();
        continue;
      }
      const h = HEADING_RE.exec(line);
      if (h) {
        flush();
        blocks.push({ type: 'heading', level: h[1].length, inline: parseInline(h[2]) });
        continue;
      }
      if (HR_RE.test(line)) {
        flush();
        blocks.push({ type: 'hr' });
        continue;
      }
      const q = QUOTE_RE.exec(line);
      if (q) {
        flush();
        const qlines = [q[1]];
        while (i + 1 < lines.length) {
          const n = QUOTE_RE.exec(lines[i + 1]);
          if (!n) break;
          qlines.push(n[1]);
          i++;
        }
        blocks.push({ type: 'quote', lines: qlines.map(parseInline) });
        continue;
      }
      if (BULLET_RE.test(line) || ORDERED_RE.test(line)) {
        flush();
        // 箇条書き・番号つきの連続行をひとつのリストに。字下げ2つで1段ネスト扱い
        const items = [];
        while (i < lines.length) {
          const lb = BULLET_RE.exec(lines[i]);
          const lo = lb ? null : ORDERED_RE.exec(lines[i]);
          if (!lb && !lo) break;
          const indent = (lb ? lb[1] : lo[1]).length;
          items.push({
            ordered: !!lo,
            num: lo ? parseInt(lo[2], 10) : 0,
            depth: Math.min(Math.floor(indent / 2), 3),
            inline: parseInline(lb ? lb[2] : lo[3]),
          });
          i++;
        }
        i--;
        blocks.push({ type: 'list', items });
        continue;
      }
      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        flush();
        const header = splitCells(line).map(parseInline);
        const rows = [];
        let k = i + 2;
        for (; k < lines.length; k++) {
          if (!lines[k].trim() || !lines[k].includes('|')) break;
          rows.push(splitCells(lines[k]).map(parseInline));
        }
        blocks.push({ type: 'table', header, rows });
        i = k - 1;
        continue;
      }
      if (!para) para = { type: 'para', lines: [] };
      para.lines.push(parseInline(line));
    }
    flush();
    return blocks;
  }

  const api = { parseMarkdown, parseInline };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MimiMarkdown = api;
})(typeof self !== 'undefined' ? self : this);
