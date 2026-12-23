// 入力待ち（attention）の共通定義と、入力欄の未送信テキスト検出
const ATTENTION_ICON = { permission: '🙋', question: '🙋', limit: '⛔', error: '🔌', unsent: '✍️' };

// tmux capture-pane -e の出力から、ゴースト文字の区間を取り除き、残りのエスケープも外す。
// Claude Code は本物の入力をデフォルト色で、プレースホルダー・ゴースト（次の入力候補・
// 「Send a message to try again」・API エラー後に残る過去メッセージ等）を
// 薄い文字（SGR 2 = dim）か 256 色の暗灰色（38;5;235〜245）で描くので、それを本物の入力と区別するため。
// 基準は ~/scripts/tab-send.py の input_box_empty() と揃える（2026-12-24: 灰色 240 のゴーストで ✍️ 誤検知）
const ESC = '\x1b';
// 区間は次のエスケープか行末まで（行をまたがない）。罫線（─）自体も灰色 245 で描かれるので、
// 罫線の検出はゴースト除去前の行で行い、除去は入力欄の行にだけかける
const GHOST_SPAN_RE = new RegExp(`${ESC}\\[(?:2|38;5;2(?:3[5-9]|4[0-5]))m[^${ESC}\\n]*`, 'g');
const ANSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'g');
function plainText(paneText, { dropGhost = false } = {}) {
  const t = dropGhost ? paneText.replace(GHOST_SPAN_RE, '') : paneText;
  return t.replace(ANSI_RE, '');
}

// 許可ダイアログ・AskUserQuestion の選択肢が画面に出ているか。
// 会話本文に同じ文字列が出ても誤検知しないよう、画面最下部の数行で「行頭が操作案内」の時だけダイアログとみなす
const DIALOG_FOOTER_RE = /^\s*(Enter to select|Esc to cancel)/;
function dialogVisible(paneText) {
  const lines = plainText(paneText).split('\n').filter((l) => l.trim() !== '');
  return lines.slice(-4).some((l) => DIALOG_FOOTER_RE.test(l));
}

// 入力欄（❯ の行）に文字が残っているかを tmux capture-pane の画面テキストから判定する。
// 罫線（─）の直後にある最後の ❯ 行を入力欄とみなす。ダイアログ表示中は対象外。
function unsentInputText(paneText) {
  if (dialogVisible(paneText)) return null;
  const raw = paneText.split('\n');
  const lines = raw.map((l) => plainText(l));
  for (let i = lines.length - 1; i >= 1; i--) {
    if (!/^─{10,}/.test(lines[i - 1])) continue;
    if (!/^❯/.test(lines[i])) continue;
    const m = plainText(raw[i], { dropGhost: true }).match(/^❯[ \u00a0]?(.*)$/);
    return (m && m[1].trim()) || null;
  }
  return null;
}

module.exports = { ATTENTION_ICON, unsentInputText, dialogVisible };
