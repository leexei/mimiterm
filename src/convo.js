// 会話ビュー: Claude Code の transcript(JSONL) を表示用エントリ列に変換する。
// 他タブ⇔このタブのやりとり（別セッションからのメッセージや定型シグナル行）には fold=true を
// 付け、レンダラーが折りたたみチップとして描画する（隠すのであって消さない）。

// 既定の折りたたみパターン（user メッセージの先頭にマッチしたら畳む）。
// settings.convo.foldPatterns（正規表現文字列の配列）で追加できる。
const DEFAULT_FOLD_PATTERNS = [
  '^【[^】]{1,40}】', // タブ→司令塔の定型シグナル（例: 【2121→司令塔】【2308】）
  '^\\[待ち', // attention relay の1行通知
  '^\\[復帰まとめ', // attention relay の復帰ダイジェスト
  '^\\[Cross-session ', // cross-session の配達・アイドル通知
];

// 既定＋追加パターンを RegExp 配列へ（壊れた正規表現は黙って捨てる）
function compileFoldPatterns(extraSources) {
  const sources = [...DEFAULT_FOLD_PATTERNS, ...(Array.isArray(extraSources) ? extraSources : [])];
  const regexes = [];
  for (const src of sources) {
    try {
      regexes.push(new RegExp(src));
    } catch {
      // 設定ミスで全体を止めない
    }
  }
  return regexes;
}

// message.content（文字列 or ブロック配列）から表示テキストを取り出す（tool_use/thinking等は除く）
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

// 表示に値しない user エントリ（スラッシュコマンドの殻・ローカルコマンド出力）
const NOISE = [/^<command-message>/, /^<local-command-stdout>/, /^<command-name>/];

function stripReminders(text) {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

// JSONL テキスト（完全な行のみ）→ [{ role, text, ts, fold, peer? }]
// 行の途中で切れたチャンク・壊れた行・サイドチェーン（サブエージェント）は読み飛ばす。
function parseTranscript(jsonlText, foldRegexes) {
  const regexes = foldRegexes || compileFoldPatterns();
  const entries = [];
  for (const line of String(jsonlText).split('\n')) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!o || o.isSidechain) continue;
    if (o.type === 'user') {
      // 別セッションからのメッセージは isMeta=true だが origin.kind==='peer' で構造的に分かる
      const peer = o.origin && o.origin.kind === 'peer' ? o.origin : null;
      if (o.isMeta && !peer) continue;
      let text;
      if (peer) {
        text = String(peer.body ?? '') || stripReminders(textOf(o.message && o.message.content));
      } else {
        text = stripReminders(textOf(o.message && o.message.content));
        if (NOISE.some((r) => r.test(text))) continue;
      }
      if (!text.trim()) continue;
      const fold = !!peer || regexes.some((r) => r.test(text));
      const entry = { role: 'user', text, ts: o.timestamp || null, fold };
      if (peer) entry.peer = { name: String(peer.name || '') };
      entries.push(entry);
    } else if (o.type === 'assistant') {
      if (o.isMeta) continue;
      const text = textOf(o.message && o.message.content).trim();
      if (!text) continue;
      entries.push({ role: 'assistant', text, ts: o.timestamp || null, fold: false });
    }
  }
  return entries;
}

module.exports = { DEFAULT_FOLD_PATTERNS, compileFoldPatterns, parseTranscript, textOf };
