const { test } = require('node:test');
const assert = require('node:assert');
const { parseMarkdown, parseInline } = require('../src/convo-markdown');

// ---- インライン ----

test('素のテキストは text トークン1つのまま', () => {
  assert.deepStrictEqual(parseInline('ただの文です。'), [{ type: 'text', text: 'ただの文です。' }]);
});

test('太字・斜体・打ち消し・インラインコード', () => {
  assert.deepStrictEqual(parseInline('**太字**と*斜体*と~~消し~~と`code`'), [
    { type: 'strong', children: [{ type: 'text', text: '太字' }] },
    { type: 'text', text: 'と' },
    { type: 'em', children: [{ type: 'text', text: '斜体' }] },
    { type: 'text', text: 'と' },
    { type: 'del', children: [{ type: 'text', text: '消し' }] },
    { type: 'text', text: 'と' },
    { type: 'code', text: 'code' },
  ]);
});

test('太字の中の斜体はネストして展開される', () => {
  assert.deepStrictEqual(parseInline('**外 *内* 外**'), [
    {
      type: 'strong',
      children: [
        { type: 'text', text: '外 ' },
        { type: 'em', children: [{ type: 'text', text: '内' }] },
        { type: 'text', text: ' 外' },
      ],
    },
  ]);
});

test('コードスパンの中の ** は強調にならない', () => {
  assert.deepStrictEqual(parseInline('`a ** b`'), [{ type: 'code', text: 'a ** b' }]);
});

test('掛け算のような孤立した * は強調にならない', () => {
  assert.deepStrictEqual(parseInline('2 * 3 * 4'), [{ type: 'text', text: '2 * 3 * 4' }]);
});

test('snake_case は斜体に誤爆しない', () => {
  assert.deepStrictEqual(parseInline('convo_fold_tail_row'), [
    { type: 'text', text: 'convo_fold_tail_row' },
  ]);
});

test('MDリンク: mimiterm://tab/ と http(s) をラベル付きリンクにする', () => {
  assert.deepStrictEqual(parseInline('[交通整理タブ](mimiterm://tab/t-abc123)を見て'), [
    { type: 'link', href: 'mimiterm://tab/t-abc123', label: '交通整理タブ' },
    { type: 'text', text: 'を見て' },
  ]);
  assert.deepStrictEqual(parseInline('[PR #7](https://github.com/x/y/pull/7)'), [
    { type: 'link', href: 'https://github.com/x/y/pull/7', label: 'PR #7' },
  ]);
});

test('裸URLは従来どおり自動リンク（閉じ鉤括弧は含めない）', () => {
  assert.deepStrictEqual(parseInline('詳細は https://example.com/a」を見て'), [
    { type: 'text', text: '詳細は ' },
    { type: 'link', href: 'https://example.com/a', label: 'https://example.com/a' },
    { type: 'text', text: '」を見て' },
  ]);
});

test('javascript: などのURLはリンク化されない', () => {
  const out = parseInline('[x](javascript:alert(1))');
  assert.ok(out.every((t) => t.type !== 'link' || /^(https?|mimiterm):/.test(t.href)));
});

// ---- ブロック ----

test('空行区切りの段落になり、段落内の改行は保持される', () => {
  const blocks = parseMarkdown('1行目\n2行目\n\n次の段落');
  assert.strictEqual(blocks.length, 2);
  assert.strictEqual(blocks[0].type, 'para');
  assert.strictEqual(blocks[0].lines.length, 2);
  assert.strictEqual(blocks[1].lines.length, 1);
});

test('見出しレベルを拾う', () => {
  const blocks = parseMarkdown('## 結論\n本文');
  assert.strictEqual(blocks[0].type, 'heading');
  assert.strictEqual(blocks[0].level, 2);
  assert.deepStrictEqual(blocks[0].inline, [{ type: 'text', text: '結論' }]);
});

test('フェンスコードは中身を展開せずそのまま持つ（言語付き・閉じ忘れも安全）', () => {
  const blocks = parseMarkdown('```js\nconst a = **not bold**;\n```\n後ろ');
  assert.deepStrictEqual(blocks[0], { type: 'code', lang: 'js', text: 'const a = **not bold**;' });
  assert.strictEqual(blocks[1].type, 'para');
  const open = parseMarkdown('```\nabc');
  assert.deepStrictEqual(open, [{ type: 'code', lang: '', text: 'abc' }]);
});

test('箇条書き・番号つき・ネストをひとつのリストにまとめる', () => {
  const blocks = parseMarkdown('- 一つ目\n- 二つ目\n  - 子\n1. 番号');
  assert.strictEqual(blocks.length, 1);
  const items = blocks[0].items;
  assert.strictEqual(items.length, 4);
  assert.strictEqual(items[0].ordered, false);
  assert.strictEqual(items[2].depth, 1);
  assert.strictEqual(items[3].ordered, true);
  assert.strictEqual(items[3].num, 1);
});

test('引用ブロックは連続行をまとめる', () => {
  const blocks = parseMarkdown('> 引用1\n> 引用2\n地の文');
  assert.strictEqual(blocks[0].type, 'quote');
  assert.strictEqual(blocks[0].lines.length, 2);
  assert.strictEqual(blocks[1].type, 'para');
});

test('罫線は hr、ただの「- 項目」はリストのまま', () => {
  assert.strictEqual(parseMarkdown('---')[0].type, 'hr');
  assert.strictEqual(parseMarkdown('- 項目')[0].type, 'list');
});

test('表: ヘッダ＋区切り行＋行をセル列に分ける', () => {
  const blocks = parseMarkdown('| 名前 | 値 |\n|---|---|\n| a | 1 |\n| b | 2 |');
  assert.strictEqual(blocks[0].type, 'table');
  assert.strictEqual(blocks[0].header.length, 2);
  assert.strictEqual(blocks[0].rows.length, 2);
  assert.deepStrictEqual(blocks[0].rows[1][0], [{ type: 'text', text: 'b' }]);
});

test('区切り行のない | 入りの文は表にしない', () => {
  const blocks = parseMarkdown('A | B のどちらか');
  assert.strictEqual(blocks[0].type, 'para');
});

test('null/undefined でも落ちない', () => {
  assert.deepStrictEqual(parseMarkdown(null), []);
  assert.deepStrictEqual(parseMarkdown(undefined), []);
});
