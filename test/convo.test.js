const { test } = require('node:test');
const assert = require('node:assert');
const { parseTranscript, compileFoldPatterns, DEFAULT_FOLD_PATTERNS } = require('../src/convo');

const line = (obj) => `${JSON.stringify(obj)}\n`;

const user = (content, extra = {}) => ({
  type: 'user',
  isSidechain: false,
  message: { role: 'user', content },
  timestamp: '2026-12-29T09:00:00.000Z',
  ...extra,
});

const assistant = (blocks, extra = {}) => ({
  type: 'assistant',
  isSidechain: false,
  message: { role: 'assistant', content: blocks },
  timestamp: '2026-12-29T09:00:05.000Z',
  ...extra,
});

test('文字列contentのuserとtextブロックのassistantを拾う', () => {
  const jsonl =
    line(user('おはよう')) +
    line(assistant([{ type: 'text', text: 'おはようございます' }, { type: 'tool_use', id: 'x', name: 'Bash', input: {} }]));
  const entries = parseTranscript(jsonl);
  assert.deepStrictEqual(
    entries.map((e) => [e.role, e.text, e.fold]),
    [
      ['user', 'おはよう', false],
      ['assistant', 'おはようございます', false],
    ]
  );
  assert.strictEqual(entries[0].ts, '2026-12-29T09:00:00.000Z');
});

test('シグナル定型文のuserはfold=trueになる', () => {
  const jsonl =
    line(user('【2121→司令塔】完了報告: PRを起案した')) +
    line(user('【2308】OK受領')) +
    line(user('[待ち🙋 question] 2121 since 17:59 mimiterm://tab/t-abc')) +
    line(user('[復帰まとめ 18:00] 止まっているタブ 2件')) +
    line(user('ふつうの会話'));
  const folds = parseTranscript(jsonl).map((e) => e.fold);
  assert.deepStrictEqual(folds, [true, true, true, true, false]);
});

test('origin.kind=peer（別セッションからのメッセージ）はisMetaでも拾い、fold=true・peer名とbodyを使う', () => {
  const jsonl = line(
    user('Another Claude session sent a message:\n<cross-session-message from="uds:/x.sock">本文</cross-session-message>', {
      isMeta: true,
      origin: { kind: 'peer', name: 'DAIOM-2308 作業タブ', body: '【2308】OK受領(18:01)' },
    })
  );
  const entries = parseTranscript(jsonl);
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].fold, true);
  assert.strictEqual(entries[0].text, '【2308】OK受領(18:01)');
  assert.deepStrictEqual(entries[0].peer, { name: 'DAIOM-2308 作業タブ' });
});

test('peer以外のisMeta・サイドチェーン・tool_resultだけのuserは出さない', () => {
  const jsonl =
    line(user('フック出力', { isMeta: true })) +
    line(user('サブエージェント側', { isSidechain: true })) +
    line(user([{ type: 'tool_result', tool_use_id: 'x', content: 'result' }]));
  assert.deepStrictEqual(parseTranscript(jsonl), []);
});

test('system-reminderは剥がし、剥がして空なら出さない', () => {
  const jsonl =
    line(user('<system-reminder>注意書き</system-reminder>本文だけ残る')) +
    line(user('<system-reminder>注意書きのみ</system-reminder>'));
  const entries = parseTranscript(jsonl);
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].text, '本文だけ残る');
});

test('スラッシュコマンドの殻・壊れた行・空行は読み飛ばす', () => {
  const jsonl =
    line(user('<command-message>hq</command-message>\n<command-name>/hq</command-name>')) +
    '{"type":"user","mess\n' + // 書き込み途中で切れた行
    '\n' +
    line(user('生き残り'));
  const entries = parseTranscript(jsonl);
  assert.deepStrictEqual(
    entries.map((e) => e.text),
    ['生き残り']
  );
});

test('compileFoldPatternsは追加パターンを足し、壊れた正規表現は捨てる', () => {
  const regexes = compileFoldPatterns(['^FOO', '(壊れた']);
  assert.strictEqual(regexes.length, DEFAULT_FOLD_PATTERNS.length + 1);
  const entries = parseTranscript(line(user('FOO: カスタム通知')), regexes);
  assert.strictEqual(entries[0].fold, true);
});
