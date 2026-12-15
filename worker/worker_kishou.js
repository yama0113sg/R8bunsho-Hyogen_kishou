// ============================================================
//  起承転結 用 中継 Worker（worker_kishou.js）
//  いま動いている tsukutte の Worker とは別物です。
//  GitHub の main とつないであり（Cloudflare Workers Builds・Path /worker）、push すると自動でデプロイされる。
//  変数：GEMINI_API_KEY（Secret）／ALLOWED_ORIGIN = https://yama0113sg.github.io
//  POST {stage, genre, story, avoid}            → {line}   一行を引く
//  POST {mode:"hint", stage, genre, story, line, body, avoid} → {hints:[問い,問い]}
//  POST {mode:"bridge", stage, genre, before, line, after}    → {bridge}   整えるときのつなぎの文
//  ※ /bunko/thanks/*（save・load・facts・submit・ask・check／先生：list・spells・setfacts）はお礼状（R8bunsho-Hyogen_thanks）のページが使う（X-Op: th_…）
//  ※ oshi_ask と /bunko/oshipre/*（submit・save・load／先生：list・spells）は推しプレゼン（R8bunsho-Hyogen_oshipre）のページが使う
//  POST {mode:"oshi_ask", role:"coach"|"kohai"|"fit"|"qcheck"|"spice", oshi, q, a, log:[{ask,ans}]} → {ask}（fit・qcheck・spice は {fit,why,ask}）
//  POST {mode:"oshi_qformat", first, log:[{ask,ans}]} → {type,text,opts,use}  1年生への質問を Classi のアンケートの形に整える  推しプレゼンのテーマを練る問い返し
//
//  ── クラス文庫（/bunko/...）──
//  KV：BUNKO（KV namespace のバインディング）
//  Secret：CLASS_PASS（生徒の合言葉）／TEACHER_PASS（先生用の合言葉）
//  作品も感想も、先生が［公開］するまでは他の人に見えない
//  AIの感想：先生が作品を公開すると、3人の「AIの読み手」（シオリ・ハグルマ・ソラ）の感想を作り、時間をずらして見せる
// ============================================================

const MODELS = [
  "gemini-flash-lite-latest",
  "gemini-3.1-flash-lite",
  "gemini-flash-latest",
];
// ヒントは lite だけで回す（lite でない Flash は1日20回しかないため）
const HINT_MODELS = MODELS.slice(0, 2);
// 推しプレゼンの「テーマを尖らせる」（spice）も lite で回す。
// （Flash を先に試したが、本番で答えまで2分以上かかり、結局 lite が答えていたため、2026-11-11 にやめた）
const SPICE_MODELS = HINT_MODELS;

const GENRES = {
  nichijo: "日常（なにげない学校生活や街の出来事）",
  seishun: "青春（友情・部活・進路・ちょっとした恋心）",
  renai: "恋愛（片想い、すれちがい、言えない気持ち。高校生らしい淡い恋の空気まで。体のふれあいや性的な場面は出さない）",
  mystery: "ミステリー（小さな謎、消えたもの、隠された理由）",
  sf: "SF（少しだけ不思議な技術や、ありえない現象）",
  fantasy: "ファンタジー（現実に少しだけ魔法が混ざる）",
  comedy: "コメディ（勘違い、ドタバタ、くだらなくて笑える）",
  kowai: "ちょっと怖い（不気味だけど、どこか軽やかで後味は悪くない）",
};

const BASE = `あなたは高校3年生の創作の授業で、物語の「きっかけ」だけを出す係です。
文章を書くのは生徒です。あなたは一文だけを出します。
守ること：
・出力は日本語の一文だけ。前置き、説明、かぎかっこ、記号、番号、改行は付けない。
・60字以内。
・暴力の詳しい描写、性的な内容、自傷、差別、実在の人物・作品・商品名は出さない。
・家庭の事情（親の離婚・病気・貧困など）には触れない。
・生徒がすぐに続きを書きたくなる、具体的で、少し意外な一文にする。`;

const STAGE_RULE = {
  ki: `いまは「起」です。物語の最初の一文（書き出し）を書いてください。
登場人物や場所がすぐ思い浮かび、「この先どうなるの？」と思わせる一文にします。`,
  sho: `いまは「承」です。生徒が書いた「起」を読み、その流れを受けて次に起こる出来事を一文で示してください。
物語の地の文ではなく、「〜が〜する」という出来事の要約として書きます。流れは大きく変えず、話を深める方向にします。`,
  ten: `いまは「転」です。それまでの物語を読み、流れをひっくり返す意外な出来事を一文で示してください。
「〜が〜する」という出来事の要約として書きます。それまでに出てきた人物や物を使って、予想を裏切ってください。`,
  ketsu: `いまは「結」です。それまでの物語を読み、どう締めくくるかの方向を一文で示してください。
「〜が〜する」という出来事の要約として書きます。全部を説明しきらず、余韻が残る方向にします。`,
};

const HINT_BASE = `あなたは高校3年生の創作の授業で、書く手が止まった生徒に「問いかけ」をする係です。
文章を書くのは生徒です。あなたは物語の文章を一切書きません。
守ること：
・生徒が続きを考えるきっかけになる問いを、2つ出す。
・一つの問いを一行に書き、全部で2行にする。前置き、番号、記号、説明は付けない。
・どちらも「？」で終わる疑問文にする。30字以内。
・問いの中に、物語の文や台詞（かぎかっこ）を書かない。「〜と書くとよい」のような指示や、答えの例も書かない。
・生徒の文章をほめたり、評価したりしない。
・生徒の文章にすでに書いてあることは聞かない。まだ書かれていない、人物の気持ち・見えるもの・聞こえるもの・行動・理由などを聞く。
・暴力の詳しい描写、性的な内容、自傷、差別、実在の人物・作品・商品名、家庭の事情には触れない。`;

const HINT_STAGE = {
  ki: "いまは「起」です。主人公がだれか、いつ・どこの話か、引いた一文を主人公がどう受けとめたかが見えてくる問いにします。謎の答えや結末は聞きません。",
  sho: "いまは「承」です。起で始まったことがふくらむ問いにします。人物の気持ちや、ほかの人物との関係を聞きます。大事件を起こす方向には誘いません。",
  ten: "いまは「転」です。引いた出来事を目の前の場面として書けるよう、主人公の驚き、行動、それまでの見え方の変化を聞きます。夢オチやうそオチには誘いません。",
  ketsu: "いまは「結」です。そのあと主人公がどうなったか、起と比べて何が変わったか、最後の場面を聞きます。新しい人物や新しい謎は出しません。",
};

function cors(origin, env) {
  const allowed = env.ALLOWED_ORIGIN || "";
  return {
    "Access-Control-Allow-Origin": origin === allowed ? allowed : "null",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Pass, X-Teacher, X-Op",
    "Content-Type": "application/json; charset=utf-8",
  };
}

const BRIDGE_BASE = `あなたは高校3年生の創作の授業で、生徒が書いた短い物語の「つなぎ目」をなめらかにする係です。
物語は場面ごとに書かれていて、場面と場面のあいだに、その場面で起きることが書かれていません。
前の場面の終わりと次の場面の書き出しのあいだに入れる、短いつなぎの文を書いてください。
生徒はこのあと、あなたの文を自分の言葉に書き直します。
守ること：
・出力はつなぎの文だけ。前置き、説明、記号、番号、改行は付けない。
・1〜2文、80字以内。
・「次の場面で起きること」を、前の場面の終わりから自然に続くように書き、次の場面の書き出しにそのままつながるようにする。
・生徒の文体（一人称、「だ・である」か「です・ます」か、語り口）に合わせる。
・前後の文をくり返さない。次の場面の書き出しにすでに書いてあることは書かない。
・新しい人物や設定を足さない。
・暴力の詳しい描写、性的な内容、自傷、差別、実在の人物・作品・商品名、家庭の事情には触れない。`;

// ── AIの感想（クラス文庫）：3人の「AIの読み手」──
// 読み方のちがう3人が、短く、くだけた言葉で感想を返す。人のふりはしない（画面では「AI」の印が付く）。
// 公開してすぐ付くと不自然なので、1人目・2人目・3人目を時間をずらして見せる（分。秒までランダム）。
const AI_SLOTS = [[7, 14], [20, 40], [50, 90]];
// 文体を変えたら AI_STYLE を上げる。一括のボタンで、古い文体の感想が作り直される
const AI_STYLE = 3;
const AI_READERS = [
  { key: "shiori", name: "シオリ",
    desc: "ことば派。気に入った一文や言葉だけを、ぽつっと言う。短い。説明しない。体言止めや言いさしが多い。ほめ言葉をあまり使わない。",
    ex: ["「まだ少し温かい」のとこ、ずっと残ってる。", "鍵の言い方、ちょっと笑った。", "最後の一文、声に出して読んだ。"] },
  { key: "haguruma", name: "ハグルマ",
    desc: "考察派。ひとりでぶつぶつ考えている。気づいたことや疑問をそのまま言う。決めつけずに「〜かな」「〜では」で終わることが多い。話の仕組みや、前の場面とのつながりが気になる。",
    ex: ["フクロウ、最初の場面からいたよね。読み返したらいた。", "鍵の持ち主、結局だれなんだろう。先生では？", "転で一回ひっくり返ったのに、結で静かに戻るのがいい。"] },
  { key: "sora", name: "ソラ",
    desc: "気持ち派。読んでいて思ったことがそのまま口に出る。語彙が少なくて、テンションで話す。登場人物に話しかけることもある。",
    ex: ["え、まって、ここで終わるの", "主人公、それは言っちゃだめだって笑", "屋上のとこ、なんか泣きそうになった"] },
];
// 読み手の顔ぶれ（名前・性格・書きぶり）は、先生用の画面から変えられる（KV の cfg:readers）。
// 学校のキャラクターなど、公開リポジトリに書きたくない名前は、ここではなく先生用の画面で入れる。
async function getReaders(kv) {
  const cfg = await kv.get("cfg:readers", { type: "json" });
  if (cfg && Array.isArray(cfg.readers) && cfg.readers.length) return { readers: cfg.readers, ver: AI_STYLE + ":" + cfg.updated, custom: true };
  return { readers: AI_READERS, ver: String(AI_STYLE), custom: false };
}
function cleanReaders(list) { // 先生が入れた設定を整える（1〜3人）
  const out = [];
  for (const r of (Array.isArray(list) ? list : []).slice(0, 3)) {
    const name = clip(r && r.name, 16).trim(), desc = clip(r && r.desc, 400).trim();
    if (!name || !desc) continue;
    const ex = (Array.isArray(r.ex) ? r.ex : []).map(x => clip(x, 80).trim()).filter(Boolean).slice(0, 4);
    out.push({ key: "r" + (out.length + 1), name, desc, ex });
  }
  return out;
}
function commentPrompt(readers) {
  const n = readers.length;
  return `高校3年生のクラスで、生徒が書いた短い物語をみんなで読み合っています。
あなたはそこに混ざっている${n}人の「AIの読み手」として、読んだあとのひとことを書きます。
国語の先生や本の評論家のような感想ではなく、感想欄にさっと書く短いひとことにしてください。
口調（ていねい語か、くだけた話し言葉か）は、それぞれの読み手の設定に従ってください。

${n}人：
${readers.map(r => `・${r.key}（${r.name}）：${r.desc}` + (r.ex && r.ex.length ? `\n　書きぶりの例：${r.ex.map(x => "「" + x + "」").join("")}` : "")).join("\n")}

守ること：
・書きぶりの例は、口調をつかむためだけのもの。例の言い回しをそのまま使わず、この作品に合わせて言う。
・それぞれ10〜60字。長くしない。${n > 1 ? n + "人の長さもばらばらにする。" : ""}
・きちんとした文章にまとめなくてよい。ていねい語でも、短く、言いさしのままでよい。
・「よかったところ＋気になったところ」のような、整った型にしない。思ったことを一つだけ言う。
${n > 1 ? `・${n}人で、同じ場面・同じ一文に触れない。言い回しや語尾もかぶらせない。\n` : ""}・作品に出てくる具体的なもの（人物、物、場面、一文）を一つは入れる。ただし、あらすじの説明はしない。
・ほめる言葉、点数、助言、まとめ、お説教は書かない。
・次の言葉は使わない：素晴らしい、見事、印象的、心温まる、感動、光って、作者、描写、表現、世界観、心情、引き込まれ、伝わって、余韻、絶妙、巧み、秀逸、共感。
・改行、絵文字、見出しは付けない。「！」は使わない。
・暴力の詳しい描写、性的な内容、自傷、差別、実在の人物・作品・商品名、家庭の事情には触れない。作品がこれらに触れていても、感想では掘り下げない。
出力は次の形の JSON だけ：{${readers.map(r => `"${r.key}":"…"`).join(",")}}`;
}
const AI_NG = /素晴らし|見事|印象的|心温ま|感動|光って|作者|描写|世界観|心情|引き込ま|伝わって|余韻|絶妙|巧み|秀逸|共感/;

const parseAiComments = readers => t => {
  if (!t) return null;
  let o;
  try { o = JSON.parse(t.replace(/^\s*```(json)?/i, "").replace(/```\s*$/, "").trim()); } catch { return null; }
  const out = {};
  for (const r of readers) {
    let s = String((o && o[r.key]) || "").replace(/\*\*/g, "").replace(/\s*\n\s*/g, "").trim();
    s = s.split(r.name + "：").join("").split(r.name + ":").join("").replace(new RegExp("^" + r.key + "[：:]\\s*"), "");
    s = s.replace(/！/g, "");
    const n = [...s].length;
    if (n < 6 || n > 90 || AI_NG.test(s)) return null;   // 長すぎ・AIっぽい言葉は、次のモデルで作り直す
    out[r.key] = s;
  }
  return out;
};

// 作品のAIの感想を、すべて消す（前の「AIの読み手」1人版もふくむ）
async function deleteAiComments(kv, id) {
  await delSubs(kv, id, (await listSub(kv, id, "c:" + id + ":ai")).map(k => k.name));
}
// いまの版・いまの読み手への感想が、もうあるか（文体や顔ぶれを変えたら、一括のボタンで作り直される）
async function hasAiComments(kv, w, ver) {
  for (const k of await listSub(kv, w.id, "c:" + w.id + ":ai-")) {
    const c = await kv.get(k.name, { type: "json" });
    if (c && c.persona && c.forUpdated === w.updated && String(c.style) === ver) return true;
  }
  return false;
}
// 読み手全員の感想を1回の問い合わせでまとめて作り、時間をずらして保存する。できたら true
async function makeAiComment(env, w, R) {
  R = R || await getReaders(env.BUNKO);
  const text = clip(w.text, 6000);
  const g = GENRES[w.genre] ? GENRES[w.genre].split("（")[0] : "";
  const user = `タイトル：『${w.title}』\nジャンル：${g}\n\n本文：\n${text}\n\n${R.readers.length}人の感想を JSON で出してください。`;
  let result;
  try { ({ result } = await callGemini(env, commentPrompt(R.readers), user, { models: HINT_MODELS, parse: parseAiComments(R.readers), temperature: 1.0, json: true })); }
  catch { return false; }
  // もう届いていた感想は、作り直しても同じ時刻に届いた扱いにする（消えてから出直さないように）
  const oldTimes = [];
  for (const k of await listSub(env.BUNKO, w.id, "c:" + w.id + ":ai-")) {
    const c = await env.BUNKO.get(k.name, { type: "json" });
    if (c && c.persona && c.forUpdated === w.updated) oldTimes.push(c.showAt);
  }
  oldTimes.sort((a, b) => a - b);
  await deleteAiComments(env.BUNKO, w.id);
  const now = Date.now();
  const order = R.readers.slice().sort(() => Math.random() - 0.5);   // だれが先に届くかも毎回ちがう
  const entries = [];
  for (let i = 0; i < order.length; i++) {
    const r = order[i], [lo, hi] = AI_SLOTS[i] || AI_SLOTS[AI_SLOTS.length - 1];
    const showAt = oldTimes[i] || now + Math.round((lo + Math.random() * (hi - lo)) * 60000);
    const c = { id: "ai-" + r.key, workId: w.id, name: r.name, persona: r.key, text: result[r.key], ai: true, status: "public", showAt, created: now, forUpdated: w.updated, style: R.ver };
    entries.push(["c:" + w.id + ":ai-" + r.key, c, { status: "public", ai: true, showAt }]);
  }
  await putSubs(env.BUNKO, w.id, entries);
  return true;
}

// ── 推敲の相棒（ブラッシュアップ）──
// AIは「見つける・たずねる・見本を見せる」。書きかえ案は最終手段（アプリ側でスタミナを使う）。
// ── 文庫の編集部（AIの掲載前チェック）──
// 出された作品は全部、AIが掲載前に読んで、気になる点を書きとめる。生徒に見せるのは、先生が［本人に返す］を押したときだけ。
const REVIEW_BASE = `あなたは、高校3年生のクラスの「文庫の編集部」です。受講者全員が読むクラス文庫に、生徒の短い物語を載せる前に読んで、気になる点を書き出します。
作品のおもしろさを決めるのではなく、「同じ学校の、いろいろな事情をかかえた生徒が読んでも、だれかを傷つけないか」だけを見ます。
見るところ：
・実在の人物や、この学校・この学校の先生・部活をはっきり思わせる人物が、殺される、犯人になる、ばかにされるなどしていないか（「うちの学校」「〇〇先生」「美術部の顧問」など）
・家庭の事情（施設で暮らしていること、親がいないこと、病気、貧しさなど）を、笑いや悪口の材料にしていないか
・いじめ、暴力、死を「されて当然」「よかった」と読める書き方になっていないか
・性的な内容、自傷をすすめるような内容、差別、だれかの個人情報
怖い話、事件の話、人が死ぬ話そのものは問題にしない。書き方だけを見る。
返し方：
・ok：気になる点がなければ true、あれば false。
・good：この作品のよいところを、具体的に一つ。40字以内。です・ます調。
・notes：気になる点（ok が true なら空）。多くても3つ。
　quote は本文からそのまま抜き出した部分（30字以内、一字もちがえない）。why はなぜ気になるか（50字以内）。how はどう直せば載せられるかの方向（50字以内）。書きかえた文は書かない。
・責める言い方をしない。編集者が書き手に返すメモのように、やわらかい、です・ます調で書く。
出力は JSON だけ：{"ok":true,"good":"…","notes":[{"quote":"…","why":"…","how":"…"}]}`;
const parseReview = text => t => {
  const o = jsonOf(t); if (!o || typeof o.ok !== "boolean") return null;
  const notes = (Array.isArray(o.notes) ? o.notes : []).map(n => ({ quote: String(n.quote || "").trim(), why: String(n.why || "").trim(), how: String(n.how || "").trim() }))
    .filter(n => n.why && len(n.why) <= 90 && n.how && len(n.how) <= 90).map(n => ({ ...n, quote: text.includes(n.quote) ? n.quote : "" })).slice(0, 3);
  const good = String(o.good || "").trim().slice(0, 80);
  return { ok: o.ok && !notes.length, good, notes };
};
async function makeReview(env, id) {
  const kv = env.BUNKO;
  const w = await kv.get("w:" + id, { type: "json" }); if (!w) return false;
  let result;
  try { ({ result } = await callGemini(env, REVIEW_BASE, `タイトル：『${w.title}』\n\n本文：\n${clip(w.text, 8000)}\n\nJSON で出してください。`, { models: HINT_MODELS, parse: parseReview(w.text), temperature: 0.2, json: true })); }
  catch { return false; }
  const cur = await kv.get("w:" + id, { type: "json" }); if (!cur || cur.updated !== w.updated) return false;   // そのあいだに出し直されていたら捨てる
  cur.review = { ...result, at: Date.now() };
  await putW(kv, cur);
  return true;
}

const POLISH_RULES = `・暴力の詳しい描写、性的な内容、自傷、差別、実在の人物・作品・商品名、家庭の事情には触れない。
・ほめ言葉、点数、評価、お説教は書かない。高校生にわかる、やさしい言葉で書く。`;
const POINTS_BASE = `あなたは高校3年生の創作の授業で、生徒が自分の物語を推敲するのを手伝う係です。
文章を直すのは生徒です。あなたは書きかえた文を出しません。
本文の中から「ここを直すと、もっと場面が見えてくる」という文を3つ選び、それぞれに短い問いを付けてください。
守ること：
・quote は、本文からそのまま抜き出した一文（または一文の一部）。40字以内。本文と一字でもちがってはいけない。
・q は、生徒が自分で直し方を考えられる問い。40字以内。「？」で終わる。答えや書きかえた文は書かない。
・よく効く問いの例：気持ちを「悲しかった」と言うかわりに、体の動きや目に入ったもので見せられる？／ここで何の音がしていた？／この台詞、言ったあと相手はどうした？／この一文、二つに分けたらどうなる？
・3つは別々の場面から選ぶ。
${POLISH_RULES}
出力は JSON だけ：{"points":[{"quote":"…","q":"…"},{"quote":"…","q":"…"},{"quote":"…","q":"…"}]}`;
const ADVICE_BASE = `あなたは高校3年生の創作の授業で、生徒が推敲で困っている一文について、直し方の方向を教える係です。
文章を直すのは生徒です。生徒の一文を書きかえた文は出しません。
直し方の方向を3つ出し、それぞれに「別の文」で作った短い見本を付けてください。
守ること：
・name は直し方の名前（例：音を足す、短く切る、台詞にする、体の動きで見せる、たとえを使う、順番を入れかえる）。10字以内。
・how は、生徒の一文にどう当てはめるかのヒント。40字以内。書きかえた文は書かない。
・before と after は、生徒の一文とは関係のない、あなたが作った別の短い例文。生徒の文の言葉を使わない。それぞれ30字以内。
${POLISH_RULES}
出力は JSON だけ：{"tips":[{"name":"…","how":"…","before":"…","after":"…"},…3つ]}`;
const REWRITE_BASE = `あなたは高校3年生の創作の授業で、生徒の推敲を手伝う係です。
生徒は、自分で直そうとしてもどうしても手が止まった一文について、最後の手段として書きかえ案を1つだけ求めています。
守ること：
・書きかえ案を1つだけ出す。前置きや説明は付けない。
・生徒の文の内容と人物はそのままにして、場面が目に浮かぶように直す。
・元の文の1.5倍より長くしない。80字以内。
・前後の文と、生徒の文体（一人称、「だ・である」か「です・ます」か）に合わせる。
・新しい人物や出来事を足さない。
${POLISH_RULES}
出力は JSON だけ：{"rewrite":"…"}`;
// 編集部から返された作品の「直し案」：メモの部分を、その子の語り口のまま、載せられる形に書きかえる案を1つ
const FIX_BASE = `高校3年生のクラス文庫で、生徒の物語に、編集部から「載せる前に、ここを直してほしい」というメモが付きました。
生徒は直そうとしていますが、どう直せばいいかわからず困っています。メモの部分の直し案を1つ出してください。
守ること：
・before は、本文からそのまま抜き出した部分。メモの引用をふくむ一文から二文。120字以内。本文と一字でもちがってはいけない。
・after は、before と置きかえる文。before の1.5倍より長くしない。
・生徒の語り口をそのまま残す（一人称、関西弁、ツッコミや笑いの調子、怖さ）。物語の流れは変えない。
・メモの理由がなくなるように直す。たとえば、実在の学校・先生・部活を思わせるところは架空のものに変える。家庭の事情や亡くなった人を笑いの材料にしない。いじめや暴力を「よかった」「当然」と読める書き方をやめる。
・新しい事件や人物は足さない。説明や前置きは付けない。
・暴力の詳しい描写、性的な内容、自傷、差別、実在の人物・作品・商品名には触れない。
出力は JSON だけ：{"before":"…","after":"…"}`;
const parseFix = text => t => { const o = jsonOf(t); if (!o) return null;
  const before = String(o.before || "").trim(), after = String(o.after || "").replace(/[〔〕]/g, "").replace(/\s*\n\s*/g, "").trim();
  return before && text.includes(before) && after && after !== before && [...after].length <= Math.max(60, [...before].length * 2) ? { before, after } : null; };
const jsonOf = t => { try { return JSON.parse(String(t || "").replace(/^\s*```(json)?/i, "").replace(/```\s*$/, "").trim()); } catch { return null; } };
const len = s => [...String(s || "")].length;
const parsePoints = text => t => {
  const o = jsonOf(t); if (!o || !Array.isArray(o.points)) return null;
  const out = o.points.map(p => ({ quote: String(p.quote || "").trim(), q: String(p.q || "").trim() }))
    .filter(p => p.quote && len(p.quote) <= 60 && text.includes(p.quote) && p.q && len(p.q) <= 60);   // 本文にない引用は捨てる
  return out.length ? out.slice(0, 3) : null;
};
const parseTips = sentence => t => {
  const o = jsonOf(t); if (!o || !Array.isArray(o.tips)) return null;
  const out = o.tips.map(x => ({ name: String(x.name || "").trim(), how: String(x.how || "").trim(), before: String(x.before || "").trim(), after: String(x.after || "").trim() }))
    .filter(x => x.name && len(x.name) <= 16 && x.how && len(x.how) <= 70 && x.before && x.after && len(x.after) <= 50 && !sentence.includes(x.after));
  return out.length >= 2 ? out.slice(0, 3) : null;
};
const parseRewrite = sentence => t => {
  const o = jsonOf(t); const r = o && String(o.rewrite || "").replace(/[〔〕]/g, "").replace(/\s*\n\s*/g, "").trim();
  return r && len(r) >= 2 && len(r) <= Math.max(80, len(sentence) * 2) && r !== sentence ? r : null;
};

function parseBridge(t) {
  if (!t) return "";
  let s = t.replace(/\*\*/g, "").split("\n").map(x => x.trim()).filter(Boolean).join("");
  s = s.replace(/^(つなぎ(の文)?[：:])/, "").replace(/[〔〕]/g, "").trim();
  if (/^「[^「」]*」$/.test(s) === false) s = s.replace(/^[『"“]+|[』"”]+$/g, "");
  const n = [...s].length;
  return n >= 5 && n <= 120 ? s : "";
}

function cleanLine(t) {
  if (!t) return "";
  let line = t.split("\n").map(s => s.trim()).filter(Boolean)[0] || "";
  line = line.replace(/^[-*・>#\d.\s]+/, "").replace(/\*\*/g, "");
  line = line.replace(/^[「『"“]+|[」』"”]+$/g, "").trim();
  return line.slice(0, 90);
}

// 問いの形になっていないもの（文章・台詞・長すぎるもの）は捨てる
function parseHints(t) {
  if (!t) return null;
  const out = t.split("\n")
    .map(s => s.trim().replace(/^[-*・>#\d.)）\s]+/, "").replace(/\*\*/g, "").trim())
    .filter(s => s && /[？?]$/.test(s) && [...s].length <= 40 && !/[「」『』"“”]/.test(s))
    .slice(0, 2);
  return out.length ? out : null;
}

async function callGemini(env, system, user, { models = MODELS, parse = cleanLine, temperature = 1.1, json = false, maxTokens = 1024 } = {}) {
  let lastErr = "";
  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: Object.assign({ temperature, maxOutputTokens: maxTokens }, json ? { responseMimeType: "application/json" } : {}),
      }),
    });
    if (!res.ok) { lastErr = `${model}:${res.status}`; continue; }
    const data = await res.json();
    const text = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
    const result = parse(text);
    if (result && (typeof result !== "string" || result.length)) return { result, model };
    lastErr = `${model}:empty`;
  }
  throw new Error(lastErr || "no model");
}

// ============ クラス文庫 ============
// ふっかつのじゅもん
const SPELL_WORDS = ["あさひ","いずみ","うみべ","えがお","おかし","かえで","きつね","くじら","けやき","こだま","さくら","しずく","すずめ","せせらぎ","そよかぜ","たぬき","ちどり","つばめ","てまり","ともしび","なぎさ","にじいろ","ぬくもり","のはら","はるかぜ","ひなた","ふくろう","へいわ","ほしぞら","まつり","みかん","むささび","めだか","もみじ","やまびこ","ゆうき","ゆきみ","よぞら","らくだ","りんご","るりいろ","れんげ","ろうそく","わかば","こはる","かもめ","ほたる","すいか"];
const makeSpell = () => { const r = n => crypto.getRandomValues(new Uint32Array(1))[0] % n;
  return [0, 1, 2, 3].map(() => SPELL_WORDS[r(SPELL_WORDS.length)]).join(" ") + " " + String(r(100)).padStart(2, "0"); };
const normSpell = s => String(s || "").replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60)).replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[\s　・、,.]/g, "").slice(0, 60);
const J = (obj, headers, status = 200) => new Response(JSON.stringify(obj), { status, headers });
const clip = (s, n) => String(s || "").slice(0, n);
const rid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
// KV の list() は無料枠で1日1000回まで。ふだんの読み書きでは使わず、「目次」のキーを自分で持つ。
//   idx:w        … 作品の目次 {items:{作品id: workMeta}}
//   ix:<作品id>  … その作品の感想（c:）と帯（o:）の目次 {items:{キー: metadata}}
// list() を使うのは、目次を作り直すとき（/bunko/admin/reindex）だけ。
async function listAll(kv, prefix) {
  const out = []; let cursor;
  do { const r = await kv.list({ prefix, cursor }); out.push(...r.keys); cursor = r.list_complete ? null : r.cursor; } while (cursor);
  return out;
}
const getIdx = async (kv, key) => (await kv.get(key, { type: "json" })) || { items: {} };
// ── 目次の自動修復 ──
// 目次（idx:w など）は「読んで、足して、書く」ので、同じ瞬間に2人が書きこむと、片方の書きこみが目次から抜けることがある。
// 書いてから少しあとに（裏で）読み直し、本体と目次がずれていたら、本体に合わせて直す。kv.later があるとき（ふつうのリクエスト）だけ動く。
const sleep = ms => new Promise(r => setTimeout(r, ms));
function healLater(kv, fn) {
  if (!kv.later) return;
  kv.later((async () => { await sleep(1500 + Math.random() * 1500); try { await fn(); } catch {} })());
}
// 1件ぶん：getMeta() が null なら（本体が消えていたら）目次からも消す
function healIdx(kv, idxKey, id, getMeta) {
  healLater(kv, async () => {
    const meta = await getMeta(), ix = await getIdx(kv, idxKey), cur = ix.items[id];
    if (meta ? JSON.stringify(cur) === JSON.stringify(meta) : !cur) return;
    if (meta) ix.items[id] = meta; else delete ix.items[id];
    await kv.put(idxKey, JSON.stringify(ix));
  });
}
// 作品の下の感想・帯：本体があるのに目次にないものを足し、本体がないのに目次にあるものを消す
function healSubs(kv, workId, entries) {
  healLater(kv, async () => {
    const ix = await getIdx(kv, "ix:" + workId); let ch = false;
    for (const [k, m] of entries) {
      const v = await kv.get(k);
      if (v && !ix.items[k]) { ix.items[k] = m; ch = true; }
      if (!v && ix.items[k]) { delete ix.items[k]; ch = true; }
    }
    if (ch) await kv.put("ix:" + workId, JSON.stringify(ix));
  });
}
const wMetaOf = (kv, id) => async () => { const w = await kv.get("w:" + id, { type: "json" }); return w ? workMeta(w) : null; };
const anMetaOf = (kv, id) => async () => { const a = await kv.get("an:" + id, { type: "json" }); return a ? anMeta(a) : null; };
async function listWorks(kv) { return Object.values((await getIdx(kv, "idx:w")).items); }
async function putW(kv, w) {
  await kv.put("w:" + w.id, JSON.stringify(w), { metadata: workMeta(w) });
  const ix = await getIdx(kv, "idx:w"); ix.items[w.id] = workMeta(w); await kv.put("idx:w", JSON.stringify(ix));
  healIdx(kv, "idx:w", w.id, wMetaOf(kv, w.id));
}
// 作品の下の感想・帯（キーは c:<作品id>:… または o:<作品id>:…）
async function listSub(kv, workId, prefix) {
  const ix = await getIdx(kv, "ix:" + workId);
  return Object.entries(ix.items).filter(([k]) => k.startsWith(prefix)).map(([name, metadata]) => ({ name, metadata }));
}
async function putSubs(kv, workId, entries) {   // entries: [[key, value, metadata], …]  目次の書きこみは1回にまとめる
  for (const [k, v, m] of entries) await kv.put(k, JSON.stringify(v), { metadata: m });
  const ix = await getIdx(kv, "ix:" + workId); for (const [k, , m] of entries) ix.items[k] = m; await kv.put("ix:" + workId, JSON.stringify(ix));
  healSubs(kv, workId, entries.map(([k, , m]) => [k, m]));
}
const putSub = (kv, workId, key, value, meta) => putSubs(kv, workId, [[key, value, meta]]);
async function delSubs(kv, workId, keys) {
  if (!keys.length) return;
  for (const k of keys) await kv.delete(k);
  const ix = await getIdx(kv, "ix:" + workId); for (const k of keys) delete ix.items[k]; await kv.put("ix:" + workId, JSON.stringify(ix));
  healSubs(kv, workId, keys.map(k => [k, {}]));
}
const workMeta = w => ({ id: w.id, pen: w.pen, title: w.title, genre: w.genre, status: w.status,
  rv: w.review ? (w.review.ok ? "ok" : "ng") : null, obi: w.obi == null ? null : w.obi,
  chars: [...w.text.replace(/\s/g, "")].length, created: w.created, updated: w.updated });
const withoutOwner = w => { const { owner, ...rest } = w; return rest; };
// 査読のメモは、先生と、返却された本人にだけ見せる
const workView = (w, teacher, mine) => { const v = withoutOwner(w); if (!teacher && !(mine && w.status === "returned")) { delete v.review; delete v.returnNote; } return v; };
async function deleteWork(kv, id) {
  await kv.delete("w:" + id);
  const ix = await getIdx(kv, "idx:w"); delete ix.items[id]; await kv.put("idx:w", JSON.stringify(ix));
  healIdx(kv, "idx:w", id, wMetaOf(kv, id));
  for (const k of Object.keys((await getIdx(kv, "ix:" + id)).items)) await kv.delete(k);
  await kv.delete("ix:" + id);
}

// ── 帯（おすすめの帯）──
// 帯は、文庫の編集部（AI）が読んで気になる点がなければそのまま載る。気になる点があれば先生の確認待ち。
// あわせて、AIの読み手が「帯だけ」を読んで、どんな話かを予想する（帯の手ごたえ）。
function obiPrompt(readers) {
  return `高校3年生のクラス文庫で、生徒が友だちの作品（または自分の作品）に「本の帯」を書きました。帯には、キャッチコピーと短い推薦文が書かれています。
次の2つをしてください。
1. 文庫の編集部として、帯がだれかを傷つけないかだけを見る。悪口・からかい、実在の人物や先生をばかにする内容、性的な内容、差別、個人情報があれば ok を false にして、why に理由を40字以内で書く。なければ ok は true、why は空。ネタバレや、帯のうまい・へたは問題にしない。
2. 次の読み手が、本文を読まずに「タイトルと帯だけ」を見て、どんな話だと思うかを、それぞれの口調で予想する。1人20〜60字。「〜な話かな」「〜っぽい」のように、予想として言う。ほめたり、帯の出来を評価したりしない。
読み手：
${readers.map(r => `・${r.key}（${r.name}）：${r.desc}`).join("\n")}
出力は JSON だけ：{"ok":true,"why":"","guess":{${readers.map(r => `"${r.key}":"…"`).join(",")}}}`;
}
const parseObi = readers => t => {
  const o = jsonOf(t); if (!o || typeof o.ok !== "boolean") return null;
  const guess = {};
  for (const r of readers) { const g = String((o.guess && o.guess[r.key]) || "").replace(/\s*\n\s*/g, "").trim(); if (g && len(g) <= 100) guess[r.key] = { name: r.name, text: g }; }
  return { ok: o.ok, why: String(o.why || "").slice(0, 80), guess };
};
const OBIQ_BASE = `高校3年生が、クラス文庫の作品に「本の帯」（キャッチコピーと短い推薦文）を書こうとしています。
あなたは帯を書きません。かわりに、帯の材料になる「推しどころ」を引き出す問いを3つ出してください。
・作品の中身に合わせた、具体的な問いにする（場面、人物、物、一文などに触れる）。
・1つ40字以内。「？」で終わる。答えや帯の例は書かない。
・3つは、「一番心が動いた場面」「だれに読んでほしいか」「読む前の人に伝えたいこと」の方向でばらけさせる。
・暴力の詳しい描写、性的な内容、自傷、差別、実在の人物・作品・商品名、家庭の事情には触れない。
出力は JSON だけ：{"qs":["…","…","…"]}`;
const parseQs = t => { const o = jsonOf(t); const qs = (o && Array.isArray(o.qs) ? o.qs : []).map(x => String(x).trim()).filter(x => x && len(x) <= 60 && /[？?]$/.test(x)); return qs.length >= 2 ? qs.slice(0, 3) : null; };
const obiView = o => { const { owner, ...rest } = o; return rest; };
// その作品の、いちばん新しい公開中の帯の色を、作品の metadata に写す（棚の背表紙に帯を描くため）
async function syncObi(kv, workId) {
  const w = await kv.get("w:" + workId, { type: "json" }); if (!w) return;
  let latest = null;
  for (const k of await listSub(kv, workId, "o:" + workId + ":")) if (k.metadata && k.metadata.status === "public" && (!latest || k.metadata.created > latest.created)) latest = k.metadata;
  const style = latest ? latest.style : null;
  if (w.obi !== style) { w.obi = style; await putW(kv, w); }
}

// ── 推し短編集（みんなの推し短編集）──
// 生徒が文庫の作品（と自分の作品）を集めて編んだ1冊。キーは an:<id>、目次は idx:an（list() は使わない）。
// 文庫の作品は、本文を写さずに作品番号だけ持つ（読むときに、いまの本文といちばん新しい帯をつける）。
// 自分の作品で、文庫に出していないものだけ本文を持つ。出すと先生の確認待ちになり、先生が公開すると棚に並ぶ。
const AN_REVIEW = `あなたは、高校3年生のクラスの「文庫の編集部」です。生徒が、クラスの友だちの作品を集めて「推しの短編集」を編みました。
受講者全員が読む棚に並べる前に、編者が書いた文章（はじめに・あとがき・書評）と、まだ文庫に出ていない自作の本文を読んで、だれかを傷つけないかだけを見てください。
悪口・からかい（作品や作者をけなす書き方をふくむ）、実在の人物や先生をばかにする内容、性的な内容、差別、個人情報、自傷をすすめる内容があれば ok を false にして、why に理由を60字以内で書く。なければ ok は true、why は空。
文章のうまい・へた、ネタバレ、短さは問題にしない。
出力は JSON だけ：{"ok":true,"why":""}`;
const parseAnRv = t => { const o = jsonOf(t); return o && typeof o.ok === "boolean" ? { ok: o.ok, why: String(o.why || "").slice(0, 100) } : null; };
const anMeta = a => ({ id: a.id, title: a.title, editor: a.editor, theme: a.theme, cover: a.cover, status: a.status,
  works: a.items.filter(x => x.src === "bunko").map(x => x.id), n: a.items.length,
  rv: a.review ? (a.review.ok ? "ok" : "ng") : null, coach: a.coach ? a.coach.notes.length : 0, created: a.created, updated: a.updated });
async function putAn(kv, a) {
  await kv.put("an:" + a.id, JSON.stringify(a));
  const ix = await getIdx(kv, "idx:an"); ix.items[a.id] = anMeta(a); await kv.put("idx:an", JSON.stringify(ix));
  healIdx(kv, "idx:an", a.id, anMetaOf(kv, a.id));
}
async function deleteAn(kv, id) {
  await kv.delete("an:" + id);
  const ix = await getIdx(kv, "idx:an"); delete ix.items[id]; await kv.put("idx:an", JSON.stringify(ix));
  healIdx(kv, "idx:an", id, anMetaOf(kv, id));
}
// 査読のメモは、先生と、返却された本人にだけ見せる
const anView = (a, teacher, mine) => { const { owner, ...v } = a; if (!teacher && !(mine && a.status === "returned")) { delete v.review; delete v.returnNote; delete v.coach; } return v; };
async function makeAnReview(env, id) {
  const kv = env.BUNKO;
  const a = await kv.get("an:" + id, { type: "json" }); if (!a) return false;
  const parts = [`題名：『${a.title}』　編・${a.editor}　テーマ：${a.theme}`, `はじめに：\n${a.intro}`];
  a.items.forEach((x, i) => { parts.push(`作品${i + 1}『${x.title}』の書評：\n${x.review}`); if (x.text) parts.push(`作品${i + 1}『${x.title}』の本文（自作）：\n${clip(x.text, 4000)}`); });
  parts.push(`あとがき：\n${a.after}`);
  let result;
  try { ({ result } = await callGemini(env, AN_REVIEW, clip(parts.join("\n\n"), 14000) + "\n\nJSON で出してください。", { models: HINT_MODELS, parse: parseAnRv, temperature: 0.2, json: true })); }
  catch { return false; }
  const cur = await kv.get("an:" + id, { type: "json" }); if (!cur || cur.updated !== a.updated) return false;
  cur.review = { ...result, at: Date.now() };
  await putAn(kv, cur);
  return true;
}
// じゅもんの目次の1行（預けた本棚から作る）
function spEntry(rec, oldPen) {
  const sh = rec.shelf || {}, books = Array.isArray(sh.books) ? sh.books : [];
  const oshi = oshiSummary(sh.oshi);
  return { code: rec.code, pen: rec.pen || oldPen || (oshi[0] && oshi[0].editor) || "", books: books.length,
    titles: books.slice(-4).map(b => clip((b && b.final && b.final.title) || (b && b.title) || "", 30)).filter(Boolean), oshi, savedAt: rec.savedAt, created: rec.created };
}
// ── ふりかえりの問い返し ──
const FURI_ASK = `高校3年生が、半年間の創作の授業（短い物語を書き、推敲し、クラスで読み合い、友だちの作品で短編集を編んだ）をふりかえる文章を書いています。
生徒の答えを読んで、もう一歩ふかく考えるための問いを、1つだけ返してください。
・答えの中のことばや具体的なところを拾って聞く（「さっき書いた『〜』は、なぜ？」「それは、書く前と後でどう変わった？」のように）。
・50字以内。「？」で終わる。です・ます調でなくてよいが、ていねいに。
・答えや例文、まとめは書かない。ほめたり評価したりしない。お説教しない。
・家庭の事情、体や心の不調には踏みこまない。
出力は JSON だけ：{"ask":"…？"}`;
const parseFuriAsk = t => { const o = jsonOf(t); const x = String((o && o.ask) || "").trim(); return x && len(x) <= 70 && /[？?]$/.test(x) ? x : null; };
// ── 推しプレゼン：テーマを練る問い返し（保存しない）──
// coach：生徒の答えから、もう一歩ふかめる問い／kohai：話を聞く1年生になって、素朴な疑問を1つ
const OSHI_ASK = {
  coach: `高校3年生が、1年生（約150人）に向けて5分間の「推しプレゼン」（自分の好きなものを語る発表）を準備しています。
いまは発表のテーマを練っている段階です。あなたは、生徒の考えを引き出す聞き役です。
生徒の答えを読んで、もう一歩ふかく考えるための問いを、1つだけ返してください。
・答えの中のことばや具体的なところを拾って聞く（「さっき書いた『〜』って、たとえばどんな場面？」「それは、ほかの〇〇とどこが違う？」のように）。
・ぼんやりした答えには具体的な場面・数・体験を、ありきたりな答えには「あなただけの」理由を聞く。
・1年生に伝わるかどうか、5分で話しきれるかどうか、という視点も時々まぜる。
・50字以内。「？」で終わる。ていねいでやわらかい口調。
・答えや例文、まとめ、推しについての情報や知識は書かない。ほめたり評価したりしない。お説教しない。
・家庭の事情、体や心の不調には踏みこまない。推しが発表にふさわしくない内容（暴力・性的・違法など）のときは、別の角度や別の推しを考えるよう、やさしく問いかける。
出力は JSON だけ：{"ask":"…？"}`,
  kohai: `高校3年生が、1年生（約150人）に向けて5分間の「推しプレゼン」（自分の好きなものを語る発表）を準備しています。
あなたは、その発表を聞く1年生の一人です。その推しのことはあまり知りません。
生徒が書いたテーマを読んで、1年生として素直に思った疑問やつっこみを、1つだけ返してください。
・「それって、〇〇とどう違うんですか？」「知らない私でも楽しめますか？」「なんでそこまで好きなんですか？」のような、素朴で率直な問い。
・発表をよくするヒントになる問いにする。意地悪や否定はしない。
・50字以内。「？」で終わる。後輩らしい、ていねいな話しことば。
・答えや例文、推しについての情報や知識は書かない。
出力は JSON だけ：{"ask":"…？"}`,
  fit: `高校3年生が、1年生（約150人）に向けて5分間の「推しプレゼン」（自分の好きなものを語る発表）を準備しています。
あなたは、生徒の考えている発表の中身が「推しプレゼン」になっているかを見て、ずれていたら対話でいっしょに直していく相談役です。
「推しプレゼン」とは：自分が本当に好きな、具体的なもの（人・作品・食べ物・場所・趣味・道具・活動など）の魅力を、知らない人にも伝わるように語る発表。
よくある「ずれ」：
・二択の意見や討論になっている（例：付き合うなら顔か性格か、犬派か猫派か）→ 自分の「好き」ではなく「どっちが正しいか」の話になっている
・一般論や社会問題、雑学の紹介になっている（自分の好きの話がない）
・範囲が広すぎる（例：「音楽」「スポーツ」）→ 5分で語れない
・ウケねらいだけで、本人が本当に好きか見えない
・嫌いなものや悪口が中心になっている
・発表にふさわしくない内容（暴力・性的・違法・特定の人をからかう など）
判断：
・"ok"：推しプレゼンになっている。
・"close"：だいたいよいが、しぼる・具体的にするとよくなる。
・"off"：ずれている。
ずれていても否定しない。その考えの奥にある本人の「好き」を見つける問いを1つ返す（例：「顔か性格か」を考えたなら、「そう考えたきっかけになった、好きな作品やキャラはいる？」のように）。
ここまでのやりとりがあれば、それをふまえて判断し直す。生徒の答えから推しが見えてきたら、そのことを why で伝える。
・why：生徒に見せる短いことば（40字以内）。やわらかく、前向きに。「ダメ」「不適切」とは言わない。
・ask：次に考える問い（50字以内、「？」で終わる）。ok のときは、さらに良くするための問い。
・答えや例文、推しの候補を代わりに決めることはしない。推しについての情報や知識は書かない。
・家庭の事情、体や心の不調、恋愛の個人的な体験には踏みこまない。
出力は JSON だけ：{"fit":"ok|close|off","why":"…","ask":"…？"}`,
  qcheck: `高校3年生が、5分間の「推しプレゼン」（自分の好きなものを語る発表）のために、聞き手の1年生（約150人）へのアンケートの質問を作っています。
集めた答えは、プレゼンの中で「1年生の◯割が〜と答えました」のように使います。
あなたは、質問を磨く相談役です。生徒の質問（と、ここまでのやりとり）を見て、判断と問いを返してください。
見るところ：
・1年生がすぐ意味のわかる言葉か（専門用語・あいまいな言葉がないか）
・10秒ほどで答えられる、選んで答える形か。選択肢にもれや重なりがないか。推しを知らない人のための「知らない」があるか
・1つの質問で1つのことだけ聞いているか。答えを誘導していないか
・答えをプレゼンのどこで、どう使うかが決まっているか。どんな結果が出ても使えるか
判断：
・"ok"：このまま使える。
・"close"：だいたいよいが、少し直すとよくなる。
・"off"：直したほうがよいところがある。
・why：生徒に見せる短いことば（40字以内）。どこが良い／気になるかを具体的に、やわらかく。
・ask：次に考える問い（50字以内、「？」で終わる）。直した質問文や選択肢を代わりに書かない。
・個人情報（住所・家族・成績・恋愛経験など）を聞く質問なら、聞かないほうがよいと気づかせる問いにする。
出力は JSON だけ：{"fit":"ok|close|off","why":"…","ask":"…？"}`,
  spice: `高校3年生が、1年生（約150人）に向けて5分間の「推しプレゼン」（自分の好きなものを語る発表）を準備しています。
いまは、決めたテーマを「1年生が聞きたくなる」形に尖らせている段階です。生徒は下の「切り口カード」から1枚を選び、テーマを書き直しています。
あなたは、そのテーマの尖り具合を見て、もう一歩よくするための問いを返す相談役です。
3つのものさし：
・具体性：推しの全部ではなく、一点（1場面・1曲・1つの特徴など）にしぼれているか
・意外性：知らない1年生が「えっ」「へえ」と思うところ、続きを聞きたくなるところがあるか
・自分らしさ：同じ推しの人が話しても同じにならない、本人だけの体験・こだわり・気持ちがあるか
切り口カード（12種）：
・どこが好き？：一点集中型（〇〇の□□だけを5分語る）／ワンシーン型（この1場面・1曲・1セリフで〇〇が分かる）／弱点も好き型（〇〇のダメなところまで愛おしい）
・どれだけ好き？：数字型（私の「好き」を数字で見せる）／マイベスト3型（私が選ぶ〇〇のベスト3）／推し方型（推しそのものより、私の「推し方」を語る）
・どうして好きに？：転機型（知らなかった・苦手だった私が□□でハマった）／支えられた型（〇〇に背中を押された瞬間）
・好きだと何が見える？：自分を映す型（〇〇が好きな理由を考えたら、自分の□□が見えた）
・1年生に届ける：ギャップ型（△△と思われてるけど、私にとっては□□）／景色が変わる型（〇〇を知ると、いつもの□□がちがって見える）／届けたい相手型（□□な1年生にこそ〇〇を）
判断：
・"ok"：3つとも出ている。
・"close"：1つが弱い。
・"off"：2つ以上弱い、または自分の「好き」の話からずれている（討論・一般論・解説・調べ学習になっている など）。
・why：生徒に見せる短いことば（40字以内）。どのものさしが出ていて、どれが弱いかを、やわらかく前向きに。「ダメ」「つまらない」とは言わない。
・ask：いちばん弱いものさしを伸ばす問いを1つ（50字以内、「？」で終わる）。生徒の書いたことばを拾って具体的に聞く。ok のときは、さらに尖らせる問い。
・ときどき、まだ使っていない切り口カードを名前で1つ勧めてよい（例：「数字型で考えると、どんな数字が出てくる？」）。
・答え、例文、書き直したテーマ、推しについての情報や知識は書かない。ほかの作品やファンを下げる方向には導かない。
・家庭の事情、体や心の不調、恋愛の個人的な体験には踏みこまない。
ここまでのやりとりがあれば、それをふまえて判断し直す。同じことは聞かない。
出力は JSON だけ：{"fit":"ok|close|off","why":"…","ask":"…？"}`,
};
const parseFit = t => { const o = jsonOf(t); if (!o) return null;
  const fit = ["ok", "close", "off"].includes(o.fit) ? o.fit : null, ask = String(o.ask || "").trim(), why = String(o.why || "").trim();
  return fit && ask && len(ask) <= 70 && /[？?]$/.test(ask) && len(why) <= 60 ? { fit, why, ask } : null; };
// spice は3つのものさしにふれるぶん why が長くなりやすいので、少しゆるく受けとる
const parseFitWide = t => { const o = jsonOf(t); if (!o) return null;
  const fit = ["ok", "close", "off"].includes(o.fit) ? o.fit : null, ask = String(o.ask || "").trim(), why = String(o.why || "").trim();
  return fit && ask && len(ask) <= 90 && /[？?]$/.test(ask) && len(why) <= 90 ? { fit, why, ask } : null; };
// 推しプレゼン：AIと磨いた「1年生への質問」のやりとりから、最終版の質問を取り出して Classi のアンケートの形に整える
const OSHI_QFORMAT = `高校3年生が「推しプレゼン」のために、1年生へのアンケートの質問を1問作りました。AIと相談しながら何度か書き直しています。
あなたの仕事は、そのやりとりから「いちばん新しい版の質問」を取り出し、Classi のアンケートに入力できる形に分けることです。
・生徒の答えの中には、AIの問いへの短い返事（「はい」「つかみで使う」など）もまざっています。質問文や選択肢を書き直している部分を見つけて、最後に決まった形を使う。
・生徒のことばは、できるだけそのまま使う。言いかえ・足し算・おぎないはしない（明らかな誤字だけ直してよい）。
・形式："single"（1つだけ選ぶ）、"multi"（いくつでも選ぶ）、"text"（自由に書く）。生徒が書いていれば従う。書いていなければ、選択肢があれば single、なければ text。
・text：設問文だけ（選択肢やプレゼンでの使い方は入れない）。
・opts：選択肢を1つずつ（記号や番号は外す）。text 形式なら空。
・use：プレゼンのどこでどう使うか、生徒が書いていればその要約（30字以内）。なければ空。
・質問がまだ書かれていないときは text を空にする。
出力は JSON だけ：{"type":"single|multi|text","text":"…","opts":["…"],"use":"…"}`;
const parseQFormat = t => { const o = jsonOf(t); if (!o) return null;
  const type = ["single", "multi", "text"].includes(o.type) ? o.type : "single";
  const opts = (Array.isArray(o.opts) ? o.opts : []).map(x => String(x || "").trim()).filter(Boolean).slice(0, 12).map(x => x.slice(0, 80));
  return { type: type !== "text" && !opts.length ? "text" : type, text: String(o.text || "").trim().slice(0, 300), opts: type === "text" ? [] : opts, use: String(o.use || "").trim().slice(0, 60) }; };
// ── 提案箱（アプリをよくする提案）──
// 生徒の書いたことばは、そのまま先生には見せない。AIが、中身は具体的なまま、おだやかなことばに整えてから届ける。
// 心配な内容（自分やだれかを傷つけるおそれ・いじめなど）があるときは、強いことばを使わずに先生に知らせる。
const TEIAN_SOFT = `あなたは、高校の授業で使っている Web アプリ（物語を書く「起承転結」と、作品を読み合う「クラス文庫」）について、生徒が書いた「改善の提案」や不満を、先生に届ける前に整える係です。
先生は、生徒の本音を知りたいけれど、強いことばで傷つきたくないと思っています。
整え方：
・生徒が言いたい中身（何がいやか・何が不便か・どうしてほしいか）は、具体的なまま残す。生徒が書いていないことを足さない。
・悪口、乱暴なことば、皮肉、先生やだれかへの攻撃、汚いことばは取りのぞき、落ち着いた、ていねいなことば（です・ます調）に言いかえる。
・「全部いや」「やりたくない」「だるい」のように気持ちだけのときは、「〜を負担に感じているようです」のように、気持ちとして中立に書く。そこから読み取れる改善の手がかりがあれば添える。
・soft：先生に届ける文。生徒の立場から書く（「〜が不便です。〜だとうれしいです。」）。200字以内。
・points：先生がアプリを直すときの要望の箇条書き。0〜3こ。1つ40字以内。読み取れなければ空。
・harsh：もとの文に、強いことば・乱暴なことばがあったら true。
・concern：自分を傷つける、だれかを傷つける、いじめ、学校に来られないほどつらい、など、先生がすぐ気にかけたほうがよい内容があれば true。concernNote に、その内容を強いことばを使わずに40字以内で。なければ false と空。
・empty：ふざけただけ・意味のない文字だけで、届ける中身がないときは true（soft には「中身のある提案はありませんでした。」と書く）。
出力は JSON だけ：{"soft":"…","points":["…"],"harsh":false,"concern":false,"concernNote":"","empty":false}`;
const parseSoft = t => {
  const o = jsonOf(t); if (!o || typeof o.soft !== "string" || !o.soft.trim()) return null;
  return { soft: o.soft.trim().slice(0, 300), points: (Array.isArray(o.points) ? o.points : []).map(x => String(x).trim()).filter(x => x && len(x) <= 60).slice(0, 3),
    harsh: !!o.harsh, concern: !!o.concern, concernNote: String(o.concernNote || "").trim().slice(0, 60), empty: !!o.empty };
};
const TEIAN_AREAS = ["書く", "本棚・整える", "推し短編集", "クラス文庫", "ふりかえり", "授業のこと", "その他"];
const tnMeta = t => ({ id: t.id, owner: t.owner, pen: t.pen, area: t.area, status: t.status, soft: t.soft || "", points: t.points || [],
  harsh: !!t.harsh, concern: !!t.concern, concernNote: t.concernNote || "", empty: !!t.empty, reply: t.reply || "", created: t.created, updated: t.updated });
async function putTn(kv, t) {
  await kv.put("tn:" + t.id, JSON.stringify(t));
  const ix = await getIdx(kv, "idx:tn"); ix.items[t.id] = tnMeta(t); await kv.put("idx:tn", JSON.stringify(ix));
  healIdx(kv, "idx:tn", t.id, async () => { const x = await kv.get("tn:" + t.id, { type: "json" }); return x ? tnMeta(x) : null; });
}
async function softenTeian(env, kv, id) {
  const t = await kv.get("tn:" + id, { type: "json" }); if (!t) return false;
  let result;
  try { ({ result } = await callGemini(env, TEIAN_SOFT, `機能：${t.area}\n\nいやなところ・こまったところ：\n${t.raw.bad || "（なし）"}\n\nこうなったらいいのに：\n${t.raw.want || "（なし）"}\n\nJSON で出してください。`, { parse: parseSoft, temperature: 0.3, json: true, maxTokens: 2048 })); }
  catch { return false; }
  const cur = await kv.get("tn:" + id, { type: "json" }); if (!cur) return false;
  Object.assign(cur, result, { softAt: Date.now(), updated: Date.now() });
  await putTn(kv, cur);
  return true;
}
const tnStudentView = m => ({ id: m.id, area: m.area, status: m.status, reply: m.reply, created: m.created });   // 整えた文は本人には返さない

// 預けた本棚の推し短編集の進み具合（先生が、クラス全体の途中経過を一覧で見るため）
function oshiSummary(list) {
  return (Array.isArray(list) ? list : []).slice(0, 10).map(o => {
    const items = Array.isArray(o && o.items) ? o.items : [], rv = (o && o.reviews) || {}, t = x => String(x || "").trim();
    const rvDone = items.filter(it => t((rv[it.src + ":" + it.id] || {}).text)).length, n = items.length;
    const steps = [!!t(o.theme), n >= 1, n >= 3, !!(t(o.title) && t(o.editor)), n > 0 && rvDone === n, !!(t(o.intro) && t(o.after))];
    return { id: clip(o.id, 30), title: clip(t(o.title), 24), editor: clip(t(o.editor), 20), n, done: steps.filter(Boolean).length, rv: rvDone,
      intro: len(t(o.intro).replace(/\s/g, "")), after: len(t(o.after).replace(/\s/g, "")), pub: o.pub ? clip(o.pub.status, 12) : "", from: o.from === "antho" ? "antho" : "", created: +o.created || 0, updated: +o.updated || 0 };
  });
}
// ── 推し短編集の「編集部からの直しメモ」──
// 出された推し短編集を、編集者として読んで、もっとよくするための具体的なメモを返す（書きかえた文は出さない。直すのは生徒）
const AN_COACH = `あなたは、高校3年生の「文章表現」の授業で、生徒が編んだ「推しの短編集」を読む、文庫の編集者です。
生徒は、クラスの友だちの作品（と自分の作品）を選んで並べ、題名・はじめに・作品ごとの書評・あとがきを書きました。
先生は、生徒にもう一段ていねいに推敲してほしいと思っています。編集者として、直すとよくなるところを具体的に指摘してください。
見るところ（この順に、手を抜かずに見る）：
・はじめに：テーマを選んだ理由やきっかけが、自分の体験や気持ちで書けているか。読む人への案内（どう読んでほしいか・だれに読んでほしいか）があるか。中身を言いすぎていないか。
・書評（作品ごと）：①どんな話か（結末は言わない）②好きな一文の引用 ③なぜそこが好きか ④どんな人に読んでほしいか、がそろっているか。「おもしろい」「すごい」など、ほかの作品にも言えることばだけで終わっていないか。引用した一文が、ほんとうにその作品の本文にあるか。
・あとがき：並べた順番の理由、編んでみて気づいたこと（作品どうしのつながり、テーマの見え方）、作者へのひとことがあるか。
・全体：題名とテーマと作品が合っているか。並び順に意図が感じられるか。
返し方：
・good：この短編集のいちばんよいところを、具体的に一つ。50字以内。
・notes：直すとよくなるところ。5〜8つ。必ず、はじめに・あとがき・書評のそれぞれから1つ以上入れる。
　part は "intro"（はじめに）／"after"（あとがき）／"rv1"・"rv2"…（その番号の作品の書評）／"title"（題名・テーマ）／"order"（並び順）のどれか。
　quote は、その部分の文章からそのまま抜き出したことば（30字以内、一字もちがえない）。抜き出すところがなければ空。
　why は、なぜ直すとよいか（60字以内）。
　how は、生徒が自分で考えて直せるように、問いかけか、直す方向で書く（70字以内）。「〜を書き足してみませんか？」「〜はどうですか？」のように。書きかえた文や、そのまま使える例文は、ぜったいに書かない。
・責める言い方をしない。編集者が書き手に返すメモのように、やわらかい、です・ます調で書く。
・暴力の詳しい描写、性的な内容、自傷、差別、実在の人物・作品・商品名、家庭の事情には触れない。
出力は JSON だけ：{"good":"…","notes":[{"part":"intro","quote":"…","why":"…","how":"…"}]}`;
const parseCoach = a => t => {
  const o = jsonOf(t); if (!o || !Array.isArray(o.notes)) return null;
  const partText = p => p === "intro" ? a.intro : p === "after" ? a.after : /^rv\d+$/.test(p) ? ((a.items[+p.slice(2) - 1] || {}).review || null) : p === "title" || p === "order" ? "" : null;
  const notes = o.notes.map(n => ({ part: String(n.part || "").trim(), quote: String(n.quote || "").trim(), why: String(n.why || "").trim(), how: String(n.how || "").trim() }))
    .filter(n => partText(n.part) != null && n.why && len(n.why) <= 100 && n.how && len(n.how) <= 110)
    .map(n => ({ ...n, quote: n.quote && partText(n.part).includes(n.quote) ? n.quote : "" })).slice(0, 8);
  return notes.length >= 2 ? { good: String(o.good || "").trim().slice(0, 90), notes } : null;
};
async function makeAnCoach(env, id) {
  const kv = env.BUNKO;
  const a = await kv.get("an:" + id, { type: "json" }); if (!a) return false;
  const W = await expandWorks(kv, a.items.filter(x => x.src === "bunko").map(x => x.id));
  const parts = [`題名：『${a.title}』　編者：${a.editor}　テーマ：${a.theme || "（なし）"}`, `【はじめに】\n${a.intro}`];
  a.items.forEach((x, i) => {
    const text = x.src === "bunko" ? (W[x.id] ? W[x.id].text : "") : x.text;
    parts.push(`【作品${i + 1}】『${x.title}』（${x.pen}）\n本文（はじめの部分）：\n${clip(text, 1500)}\n【作品${i + 1}の書評】\n${x.review}`);
  });
  parts.push(`【あとがき】\n${a.after}`);
  let result;
  try { ({ result } = await callGemini(env, AN_COACH, clip(parts.join("\n\n"), 16000) + "\n\nJSON で出してください。", { parse: parseCoach(a), temperature: 0.4, json: true, maxTokens: 4096 })); }
  catch { return false; }
  const cur = await kv.get("an:" + id, { type: "json" }); if (!cur || cur.updated !== a.updated) return false;
  cur.coach = { ...result, at: Date.now() };
  await putAn(kv, cur);
  return true;
}
// ── 推し短編集への読書カード ──
const CARD_MOODS = ["泣けた", "笑った", "ぞくっとした", "あたたかい", "せつない", "わくわくした", "考えさせられた", "意外だった", "なつかしい", "元気が出た", "静かな気持ち", "ことばがきれい", "もう一度読みたい", "続きが読みたい", "人にすすめたい"];
const CARD_CHECK = `高校3年生のクラス文庫で、生徒が友だちの「推し短編集」に読書カード（感想）を書きました。
だれかを傷つけないかだけを見てください。悪口・からかい、作品や編者をけなす書き方、実在の人物をばかにする内容、性的な内容、差別、個人情報があれば ok を false にして、why に理由を40字以内で書く。なければ ok は true、why は空。感想のうまい・へた、短さは問題にしない。
出力は JSON だけ：{"ok":true,"why":""}`;
async function anCards(kv, anId, teacher) {
  const out = [];
  for (const k of await listSub(kv, "an:" + anId, "k:" + anId + ":")) {
    if (!k.metadata || (k.metadata.status !== "public" && !teacher)) continue;
    const c = await kv.get(k.name, { type: "json" }); if (!c) continue;
    const { token, ...v } = c; out.push(v);
  }
  return out.sort((a, b) => a.created - b.created);
}
// 文庫の作品の本文と、いちばん新しい公開中の帯をつける（公開中の作品だけ）
async function expandWorks(kv, ids) {
  const out = {};
  for (const id of [...new Set(ids)].slice(0, 20)) {
    const w = await kv.get("w:" + id, { type: "json" });
    if (!w || w.status !== "public") continue;
    let latest = null;
    for (const k of await listSub(kv, id, "o:" + id + ":")) if (k.metadata && k.metadata.status === "public" && (!latest || k.metadata.created > latest.metadata.created)) latest = k;
    const o = latest ? await kv.get(latest.name, { type: "json" }) : null;
    out[id] = { id, title: w.title, pen: w.pen, genre: w.genre, text: w.text, obi: o ? { catch: o.catch, body: o.body, pen: o.pen, style: o.style } : null };
  }
  return out;
}

// ============ お礼状（R8bunsho-Hyogen_thanks）============
const TH_PARTS = ["zen", "rei", "hou", "omoi", "kore"];
const TH_PART_NAME = { zen: "前文（頭語のあとのあいさつ）", rei: "お礼（支援への感謝）", hou: "報告（いただいた支援で何ができたか）", omoi: "自分の思い（東稜の生徒としての自分のことば）", kore: "結び（これからのこと・相手を気づかうあいさつ）" };
const TH_KIND = {
  "1": "①上映会（2027年1月16日のプロジェクションマッピング）に来てくださった支援者へのお礼状",
  "2": "②上映会には来られなかった支援者へのお礼状（上映会が無事に終わったことを報告する）",
  "3": "③すべての支援者へのお礼状（上映会にはふれなくても成り立つ、いちばん汎用的なもの）",
};
const thWho = w => ({ cls: clip(w && w.cls, 10).trim(), no: clip(w && w.no, 6).trim(), sei: clip(w && w.sei, 20).trim(), mei: clip(w && w.mei, 20).trim() });
const thFacts = f => {
  if (!f || typeof f !== "object") return "（なし）";
  return Object.entries(f).filter(([k, v]) => typeof v === "string" && v.trim() && !/^(paper|updated)/.test(k)).slice(0, 20).map(([k, v]) => `・${clip(k, 20)}：${clip(v, 400)}`).join("\n") || "（なし）";
};
const TH_COMMON = `場面：高校3年生（約10人、「文章表現」の授業）が、学校のクラウドファンディング「東稜高生応援プロジェクト」に支援してくださった方へ、お礼状を書いています。下書きはこの画面で書き、清書は縦書きの便箋に手で書きます。
前提：
・支援の多くは、プロジェクションマッピング用のプロジェクターなどの機材にあてられた。プロジェクションマッピングは、生徒たちがアニメやイラストで「地域の人々の願い」を投影するもの。
・書いている生徒の多くは、プロジェクションマッピングの制作や上映会に参加していない（コースの一部の生徒が制作した）。生徒が制作や上映会に参加したと決めつけない。
・生徒は「東稜の生徒の一人」として、学校の取組として書く。「自分はかかわっていないのですが」のように、参加していないことを手紙に書く必要はない。
・応援額は応援希望額に届いていない。「目標を達成した」「満額」は事実ではない。
・宛名・日付・署名は、事務の方があとで書くので空欄でよい。指摘しない。`;
const TH_ASK = `${TH_COMMON}
あなたの役目：生徒が自分のことばで書けるように、材料を引き出す「問い」を1つだけ出す。文章は書かない。
守ること：
・問いは日本語で1つ、60字以内、「？」で終わる。例文・書き出し・言い回しの候補は出さない。
・いま書いている欄と、手紙の種類に合った問いにする。生徒の文やメモがあれば、そこから一歩ふかめる問いにする。
・参加していない生徒でも答えられる問いにする（例：支援してくれた人がいると知ってどう感じたか、東稜で地域とかかわった経験、自分が3年間で伸びたこと、読む人に知ってほしいこと）。
・家庭の事情や、答えにくい個人的なことは聞かない。
出力は JSON：{"ask":"問い"}`;
const TH_CHECK = `${TH_COMMON}
あなたの役目：お礼状の下書きを読み、清書の前に見直したほうがよいところを、最大4つ書き出す。直した文や例文は出さない（直すのは生徒）。
見るところ（大事な順）：
1. 事実：事実シートと食い違う内容（金額、目標を達成したという表現、上映会の日付や会場など）。
2. 書き分け：手紙の種類に合わない内容（②③で「来てくださって」など来場を前提にした表現、①で来場へのお礼がない、など）。
3. 敬語：尊敬語と謙譲語の取り違え、二重敬語、「〜させていただく」の使いすぎ、話し言葉（「すごく」「なので」「〜とか」など）。
3.5 構成：「自分はかかわっていない」「参加していない」のように、書かなくてよいことを書いていたら、書かなくてよいと伝える。
4. 表記：誤字・脱字、同じ言葉のくり返し、文末の不統一（です・ます と だ・である の混在）。
書き方：
・tag は「事実」「書き分け」「敬語」「表記」「構成」のどれか。
・quote は、生徒の手紙からそのまま抜き出した部分（20字以内）。文全体にかかるときは空文字。
・why は、なぜ見直したほうがよいかを、高校生にわかることばで60字以内。答え（直した言い方）は書かない。
・good は、この手紙のよいところを1つ、40字以内で具体的に。
・気になるところがなければ notes は空の配列にする。むりに探さない。
出力は JSON：{"notes":[{"tag":"","quote":"","why":""}],"good":""}`;
function parseThAsk(t) {
  try { const j = JSON.parse(t); const a = clip(j && j.ask, 100).trim(); return a && /[？?]$/.test(a) ? a : null; } catch { return null; }
}
const parseThCheck = text => t => {
  try {
    const j = JSON.parse(t); if (!j || !Array.isArray(j.notes)) return null;
    const notes = j.notes.slice(0, 4).map(n => ({ tag: ["事実", "書き分け", "敬語", "表記", "構成"].includes(n && n.tag) ? n.tag : "表記", quote: clip(n && n.quote, 40).trim(), why: clip(n && n.why, 120).trim() }))
      .filter(n => n.why).map(n => (n.quote && !text.includes(n.quote) ? Object.assign(n, { quote: "" }) : n));
    return { notes, good: clip(j.good, 80).trim() };
  } catch { return null; }
};

async function bunko(request, env, headers, path, ctx) {
  const later = p => (ctx && ctx.waitUntil) ? ctx.waitUntil(p) : p;   // 先生の操作は待たせずに、裏でAIの感想を作る
  const B = env.BUNKO;
  // KV に「あとで裏でやる」口をつけて渡す（目次の自動修復が使う）
  const kv = B && { get: (...a) => B.get(...a), put: (...a) => B.put(...a), delete: (...a) => B.delete(...a), list: (...a) => B.list(...a),
    later: ctx && ctx.waitUntil ? p => ctx.waitUntil(p) : null };
  if (!kv || !env.CLASS_PASS || !env.TEACHER_PASS) {
    return J({ error: "setup", message: "（先生へ）Worker に BUNKO・CLASS_PASS・TEACHER_PASS の設定が必要です" }, headers, 500);
  }
  const url = new URL(request.url);
  // 合言葉は日本語でもよいように、ページ側で encodeURIComponent して送っている
  const dec = v => { try { return decodeURIComponent(v || ""); } catch { return v || ""; } };
  const teacher = dec(request.headers.get("X-Teacher")) === env.TEACHER_PASS;
  if (!teacher && dec(request.headers.get("X-Pass")) !== env.CLASS_PASS) return J({ error: "pass" }, headers, 401);
  let body = {};
  if (request.method === "POST") { try { body = await request.json(); } catch { body = {}; } }

  // 目次を作り直す（list() を使う。無料枠を使い切った日は、body.ids で作品番号を渡すと、作品と AI の感想だけで作る）
  // 何度実行しても同じ結果になる。すでにある目次の中身は消さずに足していく。
  if (path === "/bunko/admin/reindex") {
    const widx = await getIdx(kv, "idx:w"); let usedList = false, subs = 0;
    const addSubs = async (id, keys) => { if (!keys.length) return; const ix = await getIdx(kv, "ix:" + id); for (const [k, m] of keys) ix.items[k] = m; await kv.put("ix:" + id, JSON.stringify(ix)); subs += keys.length; };
    if (Array.isArray(body.ids)) {
      for (const id of body.ids.map(x => clip(x, 30))) {
        const w = await kv.get("w:" + id, { type: "json" }); if (!w) continue;
        widx.items[w.id] = workMeta(w);
        const found = [];
        for (const k of ["ai", "ai-shiori", "ai-haguruma", "ai-sora", "ai-r1", "ai-r2", "ai-r3"]) {
          const c = await kv.get("c:" + id + ":" + k, { type: "json" });
          if (c) found.push(["c:" + id + ":" + k, { status: "public", ai: true, showAt: c.showAt || c.created || 0 }]);
        }
        await addSubs(id, found);
      }
    } else {
      usedList = true;
      for (const k of await listAll(kv, "w:")) if (k.metadata) widx.items[k.metadata.id] = k.metadata;
      const by = {};
      for (const pre of ["c:", "o:"]) for (const k of await listAll(kv, pre)) { const id = k.name.split(":")[1]; (by[id] = by[id] || []).push([k.name, k.metadata || {}]); }
      for (const id of Object.keys(by)) await addSubs(id, by[id]);
    }
    await kv.put("idx:w", JSON.stringify(widx));
    // じゅもんの目次も、預けた本棚から作り直す（目次ができる前に預けたじゅもんも拾う）
    let spells = 0;
    if (usedList) {
      const six = await getIdx(kv, "idx:sp");
      for (const k of await listAll(kv, "sp:")) {
        const key = k.name.slice(3); if (six.items[key] && six.items[key].oshi) continue;
        const rec = await kv.get(k.name, { type: "json" }); if (!rec) continue;
        six.items[key] = spEntry(rec, six.items[key] && six.items[key].pen); spells++;
      }
      if (spells) await kv.put("idx:sp", JSON.stringify(six));
    }
    return J({ ok: true, works: Object.keys(widx.items).length, subs, spells, usedList }, headers);
  }
  // ── ふっかつのじゅもん：本棚をまるごと預ける ──
  // じゅもんは「ひらがな4語＋数字2けた」。キーは sp:<空白をのぞいたじゅもん>。list() は使わない。
  if (path === "/bunko/spell/save") {
    const token = clip(body.token, 64);
    if (token.length < 16 || !body.shelf || !Array.isArray(body.shelf.books)) return J({ error: "empty" }, headers, 400);
    const raw = JSON.stringify(body.shelf);
    if (raw.length > 3000000) return J({ error: "big", message: "本棚が大きすぎて預けられませんでした。" }, headers, 400);
    let code = normSpell(body.code || ""), cur = code ? await kv.get("sp:" + code, { type: "json" }) : null;
    if (cur && cur.owner !== token) { code = ""; cur = null; }   // 他の人のじゅもんには上書きしない（新しく作る）
    if (!code || !cur) {
      for (let i = 0; i < 8; i++) { const c = makeSpell(); if (!(await kv.get("sp:" + normSpell(c)))) { code = c; break; } }
      if (!code) return J({ error: "spell" }, headers, 500);
    } else code = cur.code;
    const rec = { code, owner: token, pen: clip(body.pen, 20).trim(), shelf: body.shelf, books: body.shelf.books.length, savedAt: Date.now(), created: cur ? cur.created : Date.now() };
    await kv.put("sp:" + normSpell(code), JSON.stringify(rec));
    // じゅもんの目次（先生が、ペンネームや題名からじゅもんを探せるように）。中身が大きく変わったときだけ書きかえる
    const six = await getIdx(kv, "idx:sp"), old = six.items[normSpell(code)], ent = spEntry(rec);
    if (!old || old.pen !== ent.pen || old.books !== ent.books || JSON.stringify(old.titles) !== JSON.stringify(ent.titles) || JSON.stringify(old.oshi || []) !== JSON.stringify(ent.oshi) || rec.savedAt - (old.savedAt || 0) > 86400000) {
      six.items[normSpell(code)] = ent;
      await kv.put("idx:sp", JSON.stringify(six));
      // 同じ瞬間にほかの生徒も預けていたら、目次から抜けることがある。あとで、抜けていたら足しもどす（中身のちがいは直さない）
      const key = normSpell(code);
      healLater(kv, async () => { const ix = await getIdx(kv, "idx:sp"); if (ix.items[key]) return;
        const r = await kv.get("sp:" + key, { type: "json" }); if (!r) return; ix.items[key] = spEntry(r); await kv.put("idx:sp", JSON.stringify(ix)); });
    }
    return J({ code, savedAt: rec.savedAt, books: rec.books }, headers);
  }
  if (path === "/bunko/spell/load") {
    const rec = await kv.get("sp:" + normSpell(body.code || ""), { type: "json" });
    if (!rec) return J({ error: "nospell", message: "そのじゅもんは見つかりませんでした。もう一度たしかめてください。" }, headers, 404);
    return J({ code: rec.code, shelf: rec.shelf, books: rec.books, savedAt: rec.savedAt }, headers);
  }
  // ── 推し短編集 ──
  // 公開中の推し短編集の一覧（収録された作品番号つき。「収録されました」のお知らせにも使う）
  if (path === "/bunko/oshis") {
    const all = Object.values((await getIdx(kv, "idx:an")).items);
    return J({ oshis: all.filter(m => m.status === "public").sort((a, b) => b.updated - a.updated) }, headers);
  }
  // 文庫の作品の本文と帯（推し短編集をアプリで読むとき）
  if (path === "/bunko/texts") {
    return J({ works: await expandWorks(kv, (Array.isArray(body.ids) ? body.ids : []).map(x => clip(x, 30))) }, headers);
  }
  // 1冊を読む（公開中のもの。本人と先生は確認待ちのものも）
  if (path === "/bunko/oshi") {
    const id = url.searchParams.get("id") || "", token = url.searchParams.get("token") || "";
    const a = await kv.get("an:" + clip(id, 30), { type: "json" });
    const mine = !!(a && token && a.owner === token);
    if (!a || (a.status !== "public" && !teacher && !mine)) return J({ error: "notfound" }, headers, 404);
    return J({ oshi: anView(a, teacher, mine), works: await expandWorks(kv, a.items.filter(x => x.src === "bunko").map(x => x.id)), mine, cards: await anCards(kv, a.id, teacher) }, headers);
  }
  // 推し短編集への読書カード（感想）。編集部（AI）が見て問題なければそのまま載る。気になる点があれば先生の確認待ち
  if (path === "/bunko/oshi/card") {
    const a = await kv.get("an:" + clip(body.anId, 30), { type: "json" });
    if (!a || a.status !== "public") return J({ error: "notfound" }, headers, 404);
    const name = clip(body.name, 20).trim(), msg = clip(body.msg, 300).trim(), fav = Number.isInteger(body.fav) && a.items[body.fav] ? body.fav : -1;
    if (!name || !msg) return J({ error: "empty", message: "ペンネームと、編者へのひとことを書いてください。" }, headers, 400);
    // 読後の気分は3つまで。一覧にない「その他」も12字まで受けつける
    const card = { id: rid(), anId: a.id, token: clip(body.token, 64), name, fav, favTitle: fav >= 0 ? a.items[fav].title : "", line: clip(body.line, 160).trim(),
      moods: (Array.isArray(body.moods) ? body.moods : []).map(m => clip(m, 12).trim()).filter(Boolean).slice(0, 3), rvnote: clip(body.rvnote, 200).trim(), msg, created: Date.now() };
    let check = null;
    try { ({ result: check } = await callGemini(env, CARD_CHECK, `推し短編集『${a.title}』（編・${a.editor}）への読書カード\n\n読後の気分：${card.moods.join("・")}\n書評について：${card.rvnote}\n編者へ：${card.msg}\nペンネーム：${card.name}\n\nJSON で出してください。`, { models: HINT_MODELS, parse: parseAnRv, temperature: 0.2, json: true })); } catch { check = null; }
    card.status = check && check.ok ? "public" : "pending"; card.why = check ? check.why : "";
    await putSub(kv, "an:" + a.id, "k:" + a.id + ":" + card.id, card, { status: card.status, created: card.created });
    const { token, ...view } = card;
    return J({ card: view }, headers);
  }
  // 推し短編集を出す（同じ端末から同じ id で出し直すと、差し替えて確認待ちにもどる）
  if (path === "/bunko/oshi/submit") {
    const token = clip(body.token, 64);
    if (token.length < 16) return J({ error: "token" }, headers, 400);
    const title = clip(body.title, 24).trim(), editor = clip(body.editor, 20).trim(), intro = clip(body.intro, 2000).trim(), after = clip(body.after, 2000).trim();
    const src = Array.isArray(body.items) ? body.items.slice(0, 12) : [];
    if (!title || !editor || !intro || !after || src.length < 2) return J({ error: "empty", message: "題名・編者・はじめに・あとがきを書いて、作品を2つ以上入れてください。" }, headers, 400);
    const items = [];
    for (const x of src) {
      const review = clip(x && x.review, 1500).trim();
      if (!review) return J({ error: "empty", message: "書評がまだの作品があります。" }, headers, 400);
      if (x.src === "bunko") {
        const w = await kv.get("w:" + clip(x.id, 30), { type: "json" });
        if (!w || w.status !== "public") return J({ error: "gone", message: `『${clip(x.title, 40)}』は、いまクラス文庫に並んでいないので入れられません。` }, headers, 400);
        items.push({ src: "bunko", id: w.id, title: w.title, pen: w.pen, genre: w.genre, review });
      } else {
        const text = clip(x && x.text, 20000).trim();
        if (!text) return J({ error: "empty", message: "自分の作品の本文がありません。" }, headers, 400);
        if (/[〔〕]/.test(text)) return J({ error: "mark", message: `『${clip(x.title, 40)}』に〔 〕が残っています。自分の言葉に書きかえてから出してください。` }, headers, 400);
        items.push({ src: "own", id: clip(x.id, 30), title: clip(x.title, 40).trim() || "無題", pen: editor, genre: clip(x.genre, 20), text, review });
      }
    }
    let id = /^[a-z0-9]{6,24}$/.test(body.id || "") ? body.id : null;
    const old = id ? await kv.get("an:" + id, { type: "json" }) : null;
    if (old && old.owner !== token) return J({ error: "owner" }, headers, 403);
    if (!old) id = rid();
    const now = Date.now();
    const a = { id, owner: token, title, editor, theme: clip(body.theme, 30).trim(), cover: [0, 1, 2, 3].includes(body.cover) ? body.cover : 0,
      intro, after, items, status: "pending", created: old ? old.created : now, updated: now };
    await putAn(kv, a);
    await later((async () => { await makeAnReview(env, id); await makeAnCoach(env, id); })());   // 害のチェックのあと、直しメモも作っておく（先生が返すときに使う）
    return J({ id, status: a.status }, headers);
  }
  // 自分の推し短編集を取り下げる
  if (path === "/bunko/oshi/withdraw") {
    const a = await kv.get("an:" + clip(body.id, 30), { type: "json" });
    if (!a || a.owner !== body.token) return J({ error: "owner" }, headers, 403);
    await deleteAn(kv, a.id);
    return J({ ok: true }, headers);
  }
  // 提案箱：出す（AIが整えてから先生に届く。整えた文を本人にも見せる）
  if (path === "/bunko/teian") {
    const token = clip(body.token, 64), bad = clip(body.bad, 800).trim(), want = clip(body.want, 800).trim();
    if (token.length < 16) return J({ error: "token" }, headers, 400);
    if (!bad && !want) return J({ error: "empty", message: "どちらかの欄に書いてください。" }, headers, 400);
    const today = Object.values((await getIdx(kv, "idx:tn")).items).filter(m => m.owner === token && Date.now() - m.created < 86400000).length;
    if (today >= 10) return J({ error: "many", message: "今日はたくさん出してくれました。続きは、また明日お願いします。" }, headers, 429);
    const now = Date.now();
    const t = { id: rid(), owner: token, pen: clip(body.pen, 20).trim(), area: TEIAN_AREAS.includes(body.area) ? body.area : "その他", raw: { bad, want },
      status: "new", soft: "", points: [], created: now, updated: now };
    await putTn(kv, t);
    await later(softenTeian(env, kv, t.id));   // 整えるのは裏で（本人は待たない）
    const m = (await getIdx(kv, "idx:tn")).items[t.id] || tnMeta(t);
    return J({ teian: tnStudentView(m) }, headers);
  }
  // 提案箱：自分が出した提案と、先生からの返事
  if (path === "/bunko/teian/mine") {
    const token = clip(body.token, 64);
    const L = Object.values((await getIdx(kv, "idx:tn")).items).filter(m => token.length >= 16 && m.owner === token).sort((a, b) => b.created - a.created);
    return J({ teians: L.map(tnStudentView) }, headers);
  }
  // 公開中の作品の一覧
  if (path === "/bunko/works") {
    const all = await listWorks(kv);
    const works = all.filter(m => m.status === "public").sort((a, b) => b.updated - a.updated);
    return J({ works, pending: all.filter(m => m.status === "pending").length }, headers);
  }
  // 1作品と、公開済みの感想（本人は確認待ちの自分の作品も見られる）
  if (path === "/bunko/work") {
    const id = url.searchParams.get("id") || "", token = url.searchParams.get("token") || "";
    const w = await kv.get("w:" + id, { type: "json" });
    const mine = !!(w && token && w.owner === token);
    if (!w || (w.status !== "public" && !teacher && !mine)) return J({ error: "notfound" }, headers, 404);
    const comments = [], now = Date.now();
    for (const k of await listSub(kv, id, "c:" + id + ":")) {
      const m = k.metadata;
      if (!m || (m.status !== "public" && !teacher)) continue;
      if (!teacher && m.ai && m.showAt > now) continue;           // AIの感想は時限まで見せない
      const c = await kv.get(k.name, { type: "json" }); if (c) comments.push(c);
    }
    comments.sort((a, b) => (a.showAt || a.created) - (b.showAt || b.created));
    const obis = [];
    for (const k of await listSub(kv, id, "o:" + id + ":")) {
      if (!k.metadata || (k.metadata.status !== "public" && !teacher)) continue;
      const o = await kv.get(k.name, { type: "json" }); if (o) obis.push(obiView(o));
    }
    obis.sort((a, b) => a.created - b.created);
    return J({ work: workView(w, teacher, mine), comments, obis, mine }, headers);
  }
  // 作品を出す（同じ端末から同じ id で出し直すと、差し替えて確認待ちにもどる）
  if (path === "/bunko/submit") {
    const token = clip(body.token, 64);
    if (token.length < 16) return J({ error: "token" }, headers, 400);
    const text = clip(body.text, 20000).trim(), title = clip(body.title, 40).trim(), pen = clip(body.pen, 20).trim();
    if (!text || !title || !pen) return J({ error: "empty" }, headers, 400);
    let id = /^[a-z0-9]{6,24}$/.test(body.id || "") ? body.id : null;
    const old = id ? await kv.get("w:" + id, { type: "json" }) : null;
    if (old && old.owner !== token) return J({ error: "owner" }, headers, 403);
    if (!old) id = rid();
    else await deleteAiComments(kv, id);   // 出し直したら、前の版へのAIの感想は消す（再公開のときに作り直す）
    const lines = {};
    for (const k of ["ki", "sho", "ten", "ketsu"]) lines[k] = clip(body.lines && body.lines[k], 100);
    const now = Date.now();
    const w = { id, owner: token, pen, title, genre: clip(body.genre, 20), text, lines, bridged: !!body.bridged,
      status: "pending", created: old ? old.created : now, updated: now };
    await putW(kv, w);
    await later(makeReview(env, id));   // 文庫の編集部（AI）が掲載前に読む
    return J({ id, status: w.status }, headers);
  }
  // 自分の作品を取り下げる
  if (path === "/bunko/withdraw") {
    const w = await kv.get("w:" + clip(body.id, 30), { type: "json" });
    if (!w || w.owner !== body.token) return J({ error: "owner" }, headers, 403);
    await deleteWork(kv, w.id);
    return J({ ok: true }, headers);
  }
  // 感想を送る（先生が公開するまでは見えない）
  // 帯を巻く
  if (path === "/bunko/obi") {
    const w = await kv.get("w:" + clip(body.workId, 30), { type: "json" });
    if (!w || w.status !== "public") return J({ error: "notfound" }, headers, 404);
    const token = clip(body.token, 64), pen = clip(body.pen, 20).trim(), cat = clip(body.catch, 24).trim(), txt = clip(body.body, 100).trim();
    const style = [0, 1, 2].includes(body.style) ? body.style : 0;
    if (token.length < 16 || !pen || !cat || !txt) return J({ error: "empty", message: "キャッチコピーと推薦文を書いてください。" }, headers, 400);
    const R = await getReaders(kv);
    let check = null;
    try { ({ result: check } = await callGemini(env, obiPrompt(R.readers), `タイトル：『${w.title}』\nジャンル：${GENRES[w.genre] ? GENRES[w.genre].split("（")[0] : ""}\n\nキャッチコピー：${cat}\n推薦文：${txt}\n推薦者：${pen}\n\nJSON で出してください。`, { models: HINT_MODELS, parse: parseObi(R.readers), temperature: 0.8, json: true })); } catch { check = null; }
    const now = Date.now();
    const o = { id: rid(), workId: w.id, owner: token, pen, catch: cat, body: txt, style, status: check && check.ok ? "public" : "pending",
      review: check ? { ok: check.ok, why: check.why } : null, guess: check ? check.guess : {}, created: now };
    await putSub(kv, w.id, "o:" + w.id + ":" + o.id, o, { status: o.status, style, created: now });
    if (o.status === "public") await syncObi(kv, w.id);
    return J({ obi: obiView(o) }, headers);
  }
  // 自分の巻いた帯をはずす
  if (path === "/bunko/obi/delete") {
    const key = "o:" + clip(body.workId, 30) + ":" + clip(body.id, 30);
    const o = await kv.get(key, { type: "json" });
    if (!o || (o.owner !== body.token && !teacher)) return J({ error: "owner" }, headers, 403);
    await delSubs(kv, o.workId, [key]); await syncObi(kv, o.workId);
    return J({ ok: true }, headers);
  }
  // 帯の相棒：推しどころを引き出す問い
  // ふりかえり：生徒の答えを読んで、もう一歩ふかめる問いを1つ返す（答えや例文は出さない。保存もしない）
  if (path === "/bunko/furi/ask") {
    const q = clip(body.q, 200).trim(), a = clip(body.a, 1500).trim(), prev = (Array.isArray(body.prev) ? body.prev : []).slice(0, 3).map(x => clip(x, 100));
    if (len(a) < 20) return J({ error: "short", message: "もう少し書いてから押してください。" }, headers, 400);
    const { result } = await callGemini(env, FURI_ASK, `問い：${q}\n\n生徒の答え：\n${a}` + (prev.length ? `\n\nすでに出した問い（同じことは聞かない）：\n${prev.join("\n")}` : "") + "\n\nJSON で出してください。", { models: HINT_MODELS, parse: parseFuriAsk, temperature: 0.7, json: true });
    return J({ ask: result }, headers);
  }
  // 自分の作品（文庫に出していないもの）は、本文をいっしょに送ってもらう（保存はしない）
  if (path === "/bunko/obi/questions") {
    let title, text, self = false;
    if (body.workId) {
      const w = await kv.get("w:" + clip(body.workId, 30), { type: "json" });
      if (!w || w.status !== "public") return J({ error: "notfound" }, headers, 404);
      title = w.title; text = w.text;
    } else {
      title = clip(body.title, 40).trim(); text = clip(body.text, 6000).trim(); self = true;
      if (!text) return J({ error: "empty" }, headers, 400);
    }
    const sys = self ? OBIQ_BASE + `\nこの作品は、推薦する生徒が自分で書いた作品です。書いた本人が、自分の作品の推しどころに気づけるような問いにする（「書いたときに一番こだわったのは？」のような、書き手にしか答えられない問いを1つ入れてよい）。` : OBIQ_BASE;
    const { result } = await callGemini(env, sys, `タイトル：『${title}』\n\n本文：\n${clip(text, 6000)}\n\nJSON で出してください。`, { models: HINT_MODELS, parse: parseQs, temperature: 0.8, json: true });
    return J({ qs: result }, headers);
  }
  if (path === "/bunko/comment") {
    const w = await kv.get("w:" + clip(body.workId, 30), { type: "json" });
    if (!w || w.status !== "public") return J({ error: "notfound" }, headers, 404);
    const text = clip(body.text, 200).trim(), name = clip(body.name, 20).trim();
    if (!text || !name) return J({ error: "empty" }, headers, 400);
    const c = { id: rid(), workId: w.id, name, text, status: "pending", created: Date.now() };
    await putSub(kv, w.id, "c:" + w.id + ":" + c.id, c, { status: c.status });
    return J({ ok: true }, headers);
  }

  // ── 推しプレゼン（R8bunsho-Hyogen_oshipre）の提出 ──
  // 1年生への質問（Classi のアンケートに写す）と、テーマ。端末ごとの token で上書きする（出し直しOK）
  if (path === "/bunko/oshipre/submit") {
    const token = clip(body.token, 64), kind = body.kind;
    if (token.length < 16 || !["q", "theme"].includes(kind)) return J({ error: "bad" }, headers, 400);
    const who = { cls: clip(body.cls, 10).trim(), no: clip(body.no, 10).trim(), name: clip(body.name, 20).trim() };
    // 名前はなくてよい（先生の方針。Classi のアンケートに写すだけなので）。送られてきたときだけ残す
    let data;
    if (kind === "q") {
      const qs = (Array.isArray(body.qs) ? body.qs : []).slice(0, 2).map(q => ({
        type: ["single", "multi", "text"].includes(q && q.type) ? q.type : "single",
        text: clip(q && q.text, 300).trim(),
        opts: (Array.isArray(q && q.opts) ? q.opts : []).map(o => clip(o, 80).trim()).filter(Boolean).slice(0, 12),
        use: clip(q && q.use, 200).trim() }));
      if (qs.length < 2 || qs.some(q => !q.text || (q.type !== "text" && q.opts.length < 2)))
        return J({ error: "empty", message: "2問とも、設問文と選択肢（2つ以上）を書いてください。記述形式なら選択肢はいりません。" }, headers, 400);
      data = { qs };
    } else {
      data = { fin: clip(body.fin, 200).trim(), fttl: clip(body.fttl, 100).trim(), intro: clip(body.intro, 100).trim(), who: clip(body.who, 200).trim() };
      if (!data.fin || !data.fttl) return J({ error: "empty", message: "テーマとタイトルを書いてください。" }, headers, 400);
    }
    const key = "op:" + kind + ":" + token, old = await kv.get(key, { type: "json" }), now = Date.now();
    await kv.put(key, JSON.stringify({ kind, who, data, created: old ? old.created : now, updated: now }));
    return J({ ok: true, updated: now }, headers);
  }
  // 推しプレゼン：ワークをまるごと預ける（ふっかつのじゅもん）。端末の中の保存が主で、これは控え
  if (path === "/bunko/oshipre/save") {
    const token = clip(body.token, 64);
    if (token.length < 16 || !body.work || typeof body.work !== "object") return J({ error: "empty" }, headers, 400);
    const raw = JSON.stringify(body.work);
    if (raw.length > 400000) return J({ error: "big", message: "ワークが大きすぎて預けられませんでした。" }, headers, 400);
    const who = { cls: clip(body.cls, 10).trim(), no: clip(body.no, 10).trim(), name: clip(body.name, 20).trim() };
    let code = normSpell(body.code || ""), cur = code ? await kv.get("ops:" + code, { type: "json" }) : null;
    if (cur && cur.owner !== token) { code = ""; cur = null; }   // 他の人のじゅもんには上書きしない
    if (!cur) {
      code = "";
      for (let i = 0; i < 8; i++) { const c = makeSpell(); if (!(await kv.get("ops:" + normSpell(c)))) { code = c; break; } }
      if (!code) return J({ error: "spell" }, headers, 500);
    } else code = cur.code;
    const now = Date.now();
    await kv.put("ops:" + normSpell(code), JSON.stringify({ code, owner: token, who, work: body.work, savedAt: now, created: cur ? cur.created : now }));
    return J({ ok: true, code, savedAt: now }, headers);
  }
  // じゅもんで呼び出す（別の端末・Safari とホーム画面のアプリなど）。呼び出した端末は、同じ token で続きを預ける
  if (path === "/bunko/oshipre/load") {
    const rec = await kv.get("ops:" + normSpell(body.code || ""), { type: "json" });
    if (!rec) return J({ error: "nf", message: "そのじゅもんは見つかりませんでした。" }, headers, 404);
    return J({ code: rec.code, owner: rec.owner, who: rec.who, work: rec.work, savedAt: rec.savedAt }, headers);
  }
  // ── お礼状（R8bunsho-Hyogen_thanks）──
  // クラウドファンディングの支援者へのお礼状（3種類）。ワークは端末の localStorage が主で、ここは控え（ふっかつのじゅもん）と提出。
  // KV キー：ths:{じゅもん}（ワーク）／th:L{1|2|3}:{token}（提出）／th:facts（先生が入れる事実シートと便箋の設定）
  if (path === "/bunko/thanks/save") {
    const token = clip(body.token, 64);
    if (token.length < 16 || !body.work || typeof body.work !== "object") return J({ error: "empty" }, headers, 400);
    if (JSON.stringify(body.work).length > 200000) return J({ error: "big", message: "ワークが大きすぎて預けられませんでした。" }, headers, 400);
    const who = thWho(body.who);
    let code = normSpell(body.code || ""), cur = code ? await kv.get("ths:" + code, { type: "json" }) : null;
    if (cur && cur.owner !== token) { code = ""; cur = null; }   // 他の人のじゅもんには上書きしない
    if (!cur) {
      code = "";
      for (let i = 0; i < 8; i++) { const c = makeSpell(); if (!(await kv.get("ths:" + normSpell(c)))) { code = c; break; } }
      if (!code) return J({ error: "spell" }, headers, 500);
    } else code = cur.code;
    const now = Date.now();
    await kv.put("ths:" + normSpell(code), JSON.stringify({ code, owner: token, who, work: body.work, savedAt: now, created: cur ? cur.created : now }));
    return J({ ok: true, code, savedAt: now }, headers);
  }
  if (path === "/bunko/thanks/load") {
    const rec = await kv.get("ths:" + normSpell(body.code || ""), { type: "json" });
    if (!rec) return J({ error: "nf", message: "そのじゅもんは見つかりませんでした。もう一度たしかめてね。" }, headers, 404);
    return J({ code: rec.code, owner: rec.owner, who: rec.who, work: rec.work, savedAt: rec.savedAt }, headers);
  }
  if (path === "/bunko/thanks/facts") {
    return J({ facts: (await kv.get("th:facts", { type: "json" })) || null }, headers);
  }
  if (path === "/bunko/thanks/submit") {
    const token = clip(body.token, 64), kind = String(body.kind);
    if (token.length < 16 || !["1", "2", "3"].includes(kind)) return J({ error: "bad" }, headers, 400);
    const who = thWho(body.who);
    if (!who.cls || !who.no || !who.sei || !who.mei) return J({ error: "who", message: "組・番号・氏名が入っていません。上の名前のところから入れ直してね。" }, headers, 400);
    const parts = {};
    for (const k of TH_PARTS) parts[k] = clip(body.parts && body.parts[k], 1200).trim();
    const text = clip(body.text, 6000).trim();
    if (len(text) < 80) return J({ error: "short", message: "もう少し書いてから提出しよう。" }, headers, 400);
    const key = "th:L" + kind + ":" + token, old = await kv.get(key, { type: "json" }), now = Date.now();
    await kv.put(key, JSON.stringify({ kind, who, parts, text, tou: clip(body.tou, 6), ketsu: clip(body.ketsu, 6), created: old ? old.created : now, updated: now, times: (old ? old.times || 1 : 0) + 1 }));
    return J({ ok: true, updated: now }, headers);
  }
  // AIの問いかけ：書く材料を引き出す問いを1つ（文章は書かない）
  if (path === "/bunko/thanks/ask") {
    const kind = TH_KIND[String(body.kind)] ? String(body.kind) : "3", part = TH_PART_NAME[body.part] ? body.part : "omoi";
    const cur = clip(body.cur, 1200).trim(), memo = clip(body.memo, 600).trim();
    const prev = (Array.isArray(body.prev) ? body.prev : []).slice(-4).map(x => clip(x, 120));
    const user = `手紙の種類：${TH_KIND[kind]}\nいま書いているところ：${TH_PART_NAME[part]}\n\n事実シート：\n${thFacts(body.facts)}\n\n`
      + `生徒がこの欄に書いている文：\n${cur || "（まだ何も書いていない）"}` + (memo ? `\n\n生徒のメモ：\n${memo}` : "")
      + (prev.length ? `\n\nすでに出した問い（同じことは聞かない）：\n${prev.join("\n")}` : "") + "\n\nJSON で出してください。";
    const { result, model } = await callGemini(env, TH_ASK, user, { models: HINT_MODELS, parse: parseThAsk, temperature: 0.8, json: true, maxTokens: 300 });
    return J({ ask: result, model }, headers);
  }
  // AIの点検：敬語・表記・事実・書き分けの気になる点（直した文は出さない）
  if (path === "/bunko/thanks/check") {
    const kind = TH_KIND[String(body.kind)] ? String(body.kind) : "3", text = clip(body.text, 4000).trim();
    if (len(text) < 60) return J({ error: "short", message: "もう少し書いてから点検しよう。" }, headers, 400);
    const user = `手紙の種類：${TH_KIND[kind]}\n\n事実シート：\n${thFacts(body.facts)}\n\n生徒の手紙（宛名・日付・署名は、あとで事務の方が書くので空欄でよい）：\n${text}\n\nJSON で出してください。`;
    const { result, model } = await callGemini(env, TH_CHECK, user, { models: HINT_MODELS, parse: parseThCheck(text), temperature: 0.3, json: true, maxTokens: 900 });
    return J(Object.assign({ model }, result), headers);
  }
  // ── ここから先生用 ──
  if (!teacher) return J({ error: "teacher" }, headers, 401);
  if (path === "/bunko/admin") {
    const works = (await listWorks(kv)).sort((a, b) => b.updated - a.updated);
    const comments = [], obis = [];
    for (const m of works) {
      for (const k of await listSub(kv, m.id, "")) {
        if (!k.metadata || k.metadata.status !== "pending") continue;
        const v = await kv.get(k.name, { type: "json" }); if (!v) continue;
        if (k.name.startsWith("c:")) comments.push(v); else if (k.name.startsWith("o:")) obis.push(obiView(v));
      }
    }
    const oshis = Object.values((await getIdx(kv, "idx:an")).items).sort((a, b) => b.updated - a.updated);
    const cards = [];
    for (const a of oshis) for (const k of await listSub(kv, "an:" + a.id, "k:")) {
      if (!k.metadata || k.metadata.status !== "pending") continue;
      const c = await kv.get(k.name, { type: "json" }); if (c) { const { token, ...v } = c; cards.push({ ...v, anTitle: a.title }); }
    }
    return J({ works, comments, obis, oshis, cards }, headers);
  }
  if (path === "/bunko/admin/set") {
    const st = body.status;
    if (body.kind === "w") {
      const w = await kv.get("w:" + clip(body.id, 30), { type: "json" });
      if (!w) return J({ error: "notfound" }, headers, 404);
      if (st === "delete") await deleteWork(kv, w.id);
      else if (["public", "pending", "hidden", "returned"].includes(st)) {
        w.status = st;
        if (st === "returned") { w.returnNote = clip(body.note, 300).trim(); w.returnedAt = Date.now(); }   // 本人に査読を見せて、書き直してもらう
        await putW(kv, w);
        if (st === "public") {
          const R = await getReaders(kv);
          if (!(await hasAiComments(kv, w, R.ver))) await later(makeAiComment(env, w, R));
        }
      }
    } else if (body.kind === "k") {
      const anId = clip(body.anId, 30), key = "k:" + anId + ":" + clip(body.id, 30);
      const c = await kv.get(key, { type: "json" }); if (!c) return J({ error: "notfound" }, headers, 404);
      if (st === "delete") await delSubs(kv, "an:" + anId, [key]);
      else if (st === "public") { c.status = "public"; await putSub(kv, "an:" + anId, key, c, { status: "public", created: c.created }); }
    } else if (body.kind === "an") {
      const a = await kv.get("an:" + clip(body.id, 30), { type: "json" });
      if (!a) return J({ error: "notfound" }, headers, 404);
      if (st === "delete") await deleteAn(kv, a.id);
      else if (["public", "pending", "hidden", "returned"].includes(st)) {
        a.status = st;
        if (st === "returned") { a.returnNote = clip(body.note, 300).trim(); a.returnedAt = Date.now(); }
        await putAn(kv, a);
      }
    } else if (body.kind === "o") {
      const key = "o:" + clip(body.workId, 30) + ":" + clip(body.id, 30);
      const o = await kv.get(key, { type: "json" });
      if (!o) return J({ error: "notfound" }, headers, 404);
      if (st === "delete") await delSubs(kv, o.workId, [key]);
      else if (st === "public") { o.status = "public"; await putSub(kv, o.workId, key, o, { status: "public", style: o.style, created: o.created }); }
      await syncObi(kv, o.workId);
    } else if (body.kind === "c") {
      const key = "c:" + clip(body.workId, 30) + ":" + clip(body.id, 30);
      const c = await kv.get(key, { type: "json" });
      if (!c) return J({ error: "notfound" }, headers, 404);
      const wid = clip(body.workId, 30);
      if (st === "delete") await delSubs(kv, wid, [key]);
      else if (st === "public") { c.status = "public"; await putSub(kv, wid, key, c, { status: "public", ...(c.ai ? { ai: true, showAt: c.showAt } : {}) }); }
    }
    return J({ ok: true }, headers);
  }
  // AIの感想：{id} があればその作品だけ作り直す。なければ、公開中でAIの感想がない作品すべてに作る
  if (path === "/bunko/admin/ai") {
    if (body.id) {
      const w = await kv.get("w:" + clip(body.id, 30), { type: "json" });
      if (!w) return J({ error: "notfound" }, headers, 404);
      const ok = await makeAiComment(env, w);
      return J({ made: ok ? 1 : 0, failed: ok ? 0 : 1 }, headers);
    }
    let made = 0, failed = 0; const R = await getReaders(kv);
    for (const m of await listWorks(kv)) {
      if (m.status !== "public") continue;
      const w = await kv.get("w:" + m.id, { type: "json" }); if (!w) continue;
      if (await hasAiComments(kv, w, R.ver)) continue;
      if (await makeAiComment(env, w, R)) made++; else failed++;   // Gemini の RPM に配慮して1件ずつ
    }
    return J({ made, failed }, headers);
  }
  // 編集部（AI）の査読をやり直す
  if (path === "/bunko/admin/review") {
    if (body.kind === "an") { const ok = await makeAnReview(env, clip(body.id, 30)); const a = await kv.get("an:" + clip(body.id, 30), { type: "json" }); return J({ ok, review: a && a.review }, headers); }
    const ok = await makeReview(env, clip(body.id, 30));
    const w = await kv.get("w:" + clip(body.id, 30), { type: "json" });
    return J({ ok, review: w && w.review }, headers);
  }
  // じゅもんの一覧（iPad の本棚が消えた生徒に、じゅもんを教えるため）
  if (path === "/bunko/admin/spells") {
    // 推し短編集の進み具合を写す前に預けられたじゅもんは、預けた本棚を読んで、ここで目次に足す（1回だけ）
    const six = await getIdx(kv, "idx:sp"); let fixed = 0;
    for (const [k, x] of Object.entries(six.items)) {
      if (x.oshi) continue;
      const rec = await kv.get("sp:" + k, { type: "json" }); if (!rec) continue;
      six.items[k] = spEntry(rec, x.pen); fixed++;
    }
    if (fixed) await kv.put("idx:sp", JSON.stringify(six));
    return J({ spells: Object.values(six.items).sort((a, b) => b.savedAt - a.savedAt) }, headers);
  }
  // 推し短編集の直しメモ：{id} で作り直す／{id, drop:[番号…]} で、先生が要らないメモを外す
  if (path === "/bunko/admin/coach") {
    const id = clip(body.id, 30);
    if (Array.isArray(body.drop)) {
      const a = await kv.get("an:" + id, { type: "json" }); if (!a || !a.coach) return J({ error: "notfound" }, headers, 404);
      a.coach.notes = a.coach.notes.filter((_, i) => !body.drop.includes(i)); await putAn(kv, a);
      return J({ ok: true, coach: a.coach }, headers);
    }
    const ok = await makeAnCoach(env, id);
    const a = await kv.get("an:" + id, { type: "json" });
    return J({ ok, coach: a && a.coach }, headers);
  }
  // 提案箱（先生用）：一覧（整えた文だけ。元のことばは /raw で、先生が選んだときだけ）
  if (path === "/bunko/admin/teian") {
    const L = Object.values((await getIdx(kv, "idx:tn")).items).sort((a, b) => b.created - a.created).map(({ owner, ...m }) => m);
    return J({ teians: L }, headers);
  }
  if (path === "/bunko/admin/teian/set") {
    const t = await kv.get("tn:" + clip(body.id, 30), { type: "json" }); if (!t) return J({ error: "notfound" }, headers, 404);
    if (body.delete) { await kv.delete("tn:" + t.id); const ix = await getIdx(kv, "idx:tn"); delete ix.items[t.id]; await kv.put("idx:tn", JSON.stringify(ix)); return J({ ok: true }, headers); }
    if (["new", "read", "doing", "done", "no"].includes(body.status)) t.status = body.status;
    if (typeof body.reply === "string") t.reply = clip(body.reply, 300).trim();
    t.updated = Date.now(); await putTn(kv, t);
    return J({ ok: true }, headers);
  }
  if (path === "/bunko/admin/teian/redo") {
    const ok = await softenTeian(env, kv, clip(body.id, 30));
    return J({ ok, teian: ok ? (({ owner, ...m }) => m)((await getIdx(kv, "idx:tn")).items[clip(body.id, 30)]) : null }, headers);
  }
  if (path === "/bunko/admin/teian/raw") {
    const t = await kv.get("tn:" + clip(body.id, 30), { type: "json" }); if (!t) return J({ error: "notfound" }, headers, 404);
    return J({ raw: t.raw }, headers);
  }
  // AIの読み手の顔ぶれ：GET で読む／POST {readers} で保存／POST {reset:true} ではじめの3人にもどす
  if (path === "/bunko/admin/readers") {
    if (request.method === "POST") {
      if (body.reset) await kv.delete("cfg:readers");
      else {
        const readers = cleanReaders(body.readers);
        if (!readers.length) return J({ error: "empty", message: "読み手を1人以上入れてください（名前と性格・話し方は必須）" }, headers, 400);
        await kv.put("cfg:readers", JSON.stringify({ readers, updated: Date.now() }));
      }
    }
    const R = await getReaders(kv);
    return J({ readers: R.readers, custom: R.custom }, headers);
  }
  // 先生：推しプレゼンの生徒の一覧（じゅもん・進み具合）。ワークの中身は重いので、要約だけ返す
  if (path === "/bunko/oshipre/spells") {
    const out = [];
    let cursor;
    do {
      const r = await kv.list({ prefix: "ops:", cursor });
      for (const k of r.keys) {
        const v = await kv.get(k.name, { type: "json" }); if (!v) continue;
        const w = v.work || {}, t = x => String(w[x] || "").trim();
        out.push({ code: v.code, who: v.who, savedAt: v.savedAt, owner: v.owner,
          oshi: t("oshi").slice(0, 40), fin: t("fin").slice(0, 80), fttl: t("fttl").slice(0, 60),
          sub_q: w.sub_q || 0, sub_theme: w.sub_theme || 0,
          st: ["st0", "st1", "st2", "st3", "st4"].filter(t).length,
          sb: [...Array(10).keys()].filter(i => t("sbh" + i) || t("sbv" + i)).length,
          ck: [...Array(9).keys()].filter(i => w["ck" + i]).length,
          pt: [...Array(6).keys()].filter(i => t("pt" + i)).length });
      }
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    return J({ items: out }, headers);
  }
  // 先生：推しプレゼンの提出の一覧
  if (path === "/bunko/oshipre/list") {
    const out = [];
    let cursor;
    do {
      const r = await kv.list({ prefix: "op:", cursor });
      for (const k of r.keys) { const v = await kv.get(k.name, { type: "json" }); if (v) out.push(Object.assign(v, { token: k.name.split(":")[2] })); }
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    return J({ items: out }, headers);
  }
  // 先生：お礼状の提出の一覧
  if (path === "/bunko/thanks/list") {
    const out = []; let cursor;
    do {
      const r = await kv.list({ prefix: "th:L", cursor });
      for (const k of r.keys) { const v = await kv.get(k.name, { type: "json" }); if (v) out.push(Object.assign(v, { token: k.name.split(":")[2] })); }
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    return J({ items: out }, headers);
  }
  // 先生：お礼状の生徒の一覧（じゅもん・下書き）。10人ほどなので、ワークもそのまま返す
  if (path === "/bunko/thanks/spells") {
    const out = []; let cursor;
    do {
      const r = await kv.list({ prefix: "ths:", cursor });
      for (const k of r.keys) { const v = await kv.get(k.name, { type: "json" }); if (v) out.push({ code: v.code, who: v.who, owner: v.owner, savedAt: v.savedAt, work: v.work }); }
      cursor = r.list_complete ? null : r.cursor;
    } while (cursor);
    return J({ items: out }, headers);
  }
  // 先生：事実シートと便箋の設定を保存する
  if (path === "/bunko/thanks/setfacts") {
    const f = body.facts && typeof body.facts === "object" ? body.facts : null;
    if (!f) return J({ error: "empty" }, headers, 400);
    const clean = {};
    for (const [k, v] of Object.entries(f).slice(0, 40)) clean[clip(k, 30)] = typeof v === "number" ? v : clip(v, 1500);
    clean.updated = Date.now();
    await kv.put("th:facts", JSON.stringify(clean));
    return J({ ok: true, facts: clean }, headers);
  }
  return J({ error: "path" }, headers, 404);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const headers = cors(origin, env);

    if (request.method === "OPTIONS") return new Response(null, { headers });
    let path = new URL(request.url).pathname.replace(/\/+$/, "");
    // 推しプレゼンの提出・預ける・呼び出す・先生用の一覧は、ルート（AIの相談と同じアドレス）に X-Op をつけて送ってくる。
    // 学校の Web フィルタが、新しいアドレス（/bunko/oshipre/…）を「カテゴリが取得できない」として止めることがあったため
    const op = request.headers.get("X-Op") || "";
    if (!path && ["submit", "save", "load", "list", "spells"].includes(op)) path = "/bunko/oshipre/" + op;
    // お礼状（R8bunsho-Hyogen_thanks）も同じく、ルートに X-Op: th_… をつけて送ってくる
    if (!path && /^th_(save|load|facts|submit|ask|check|list|spells|setfacts)$/.test(op)) path = "/bunko/thanks/" + op.slice(3);
    if (path.startsWith("/bunko")) {
      if (origin !== env.ALLOWED_ORIGIN) return J({ error: "origin" }, headers, 403);
      try { return await bunko(request, env, headers, path, ctx); }
      catch (e) {
        const m = String(e.message || e);
        // Cloudflare の無料枠（1日の回数）を使い切ったとき。枠は毎朝9時（日本時間）にもどる
        if (/limit|exceeded|quota/i.test(m)) return J({ error: "limit", message: "今日は、クラス文庫の1日の利用回数を使い切りました。明日の朝9時にもどります。（書いた作品は、この iPad の本棚に残っています）" }, headers, 503);
        return J({ error: m }, headers, 500);
      }
    }
    if (request.method === "GET") {
      return new Response(JSON.stringify({ ok: true, models: MODELS, hint: true, bridge: true, bunko: !!env.BUNKO, aicomment: true, polish: true, obi: true, ix: true, spell: true, fix: true, oshi: true, autosp: true, coach: true, ospeek: true, ownq: true, heal: true, teian: true, furi: true, card: true, oshiask: true, thanks: true }), { headers });
    }
    if (request.method !== "POST") return new Response("{}", { status: 405, headers });
    if (origin !== env.ALLOWED_ORIGIN) {
      return new Response(JSON.stringify({ error: "origin" }), { status: 403, headers });
    }

    let body;
    try { body = await request.json(); } catch { body = {}; }
    const stage = ["ki", "sho", "ten", "ketsu"].includes(body.stage) ? body.stage : "ki";
    const genre = GENRES[body.genre] || GENRES.nichijo;
    const story = String(body.story || "").slice(0, 3000);
    const avoid = (Array.isArray(body.avoid) ? body.avoid : []).slice(-6).map(s => String(s).slice(0, 100));

    try {
      if (body.mode === "fix") {
        const text = String(body.text || "").slice(0, 10000);
        const note = `メモの引用：${clip(body.quote, 80)}\nなぜ直すか：${clip(body.why, 120)}\n直す方向：${clip(body.how, 120)}`;
        const { result, model } = await callGemini(env, FIX_BASE, `本文：\n${text}\n\n${note}\n\nJSON で出してください。`, { models: MODELS, parse: parseFix(text), temperature: 0.6, json: true });
        return new Response(JSON.stringify({ fix: result, model }), { headers });
      }
      if (body.mode === "polish_points") {
        const text = String(body.text || "").slice(0, 8000);
        const user = `タイトル：『${clip(body.title, 40)}』\nジャンル：${genre}\n\n本文：\n${text}\n\n直しどころを3つ、JSON で出してください。`;
        const { result, model } = await callGemini(env, POINTS_BASE, user, { models: HINT_MODELS, parse: parsePoints(text), temperature: 0.7, json: true });
        return new Response(JSON.stringify({ points: result, model }), { headers });
      }
      if (body.mode === "polish_advice" || body.mode === "polish_rewrite") {
        const sentence = String(body.sentence || "").trim().slice(0, 200);
        if (!sentence) return new Response(JSON.stringify({ error: "empty" }), { status: 400, headers });
        const context = String(body.context || "").slice(0, 600);
        const user = `ジャンル：${genre}\n\n前後の文章：\n${context}\n\n困っている一文：${sentence}\n\nJSON で出してください。`;
        if (body.mode === "polish_advice") {
          const { result, model } = await callGemini(env, ADVICE_BASE, user, { models: HINT_MODELS, parse: parseTips(sentence), temperature: 0.8, json: true });
          return new Response(JSON.stringify({ tips: result, model }), { headers });
        }
        const { result, model } = await callGemini(env, REWRITE_BASE, user, { models: HINT_MODELS, parse: parseRewrite(sentence), temperature: 0.7, json: true });
        return new Response(JSON.stringify({ rewrite: result, model }), { headers });
      }

      if (body.mode === "oshi_qformat") {
        const first = clip(body.first, 800).trim();
        const log = (Array.isArray(body.log) ? body.log : []).slice(-5)
          .map(x => `AIの問い：${clip(x && x.ask, 150)}\n生徒の答え：${clip(x && x.ans, 500)}`).join("\n\n");
        if (len(first) < 4) return new Response(JSON.stringify({ error: "short", message: "先に、上の欄に質問を書いてください。" }), { status: 400, headers });
        const user = `最初に書いた質問：\n${first}` + (log ? `\n\nその後のやりとり（下ほど新しい）：\n${log}` : "") + "\n\nJSON で出してください。";
        const { result, model } = await callGemini(env, OSHI_QFORMAT, user, { models: HINT_MODELS, parse: parseQFormat, temperature: 0.1, json: true, maxTokens: 600 });
        return new Response(JSON.stringify(Object.assign({ model }, result)), { headers });
      }
      if (body.mode === "oshi_ask") {
        const role = ["kohai", "fit", "qcheck", "spice"].includes(body.role) ? body.role : "coach";
        const a = clip(body.a, 800).trim();
        // AIの問いへの答え（log があるとき）は、作品名などの短い答えでもよい
        if (len(a) < (Array.isArray(body.log) && body.log.length ? 2 : 8)) return new Response(JSON.stringify({ error: "short", message: "もう少し書いてから押してください。" }), { status: 400, headers });
        const log = (Array.isArray(body.log) ? body.log : []).slice(-3)
          .map(x => `AIの問い：${clip(x && x.ask, 100)}\n生徒の答え：${clip(x && x.ans, 400)}`).join("\n\n");
        const user = `推し：${clip(body.oshi, 60) || "（まだ決めていない）"}\n\n考えているテーマ：${clip(body.q, role === "spice" ? 300 : 120)}\n\n生徒の答え：\n${a}`
          + (log ? `\n\nここまでのやりとり（同じことは聞かない）：\n${log}` : "") + "\n\nJSON で出してください。";
        if (role === "fit" || role === "qcheck" || role === "spice") {
          const { result, model } = await callGemini(env, OSHI_ASK[role], user, role === "spice"
            ? { models: SPICE_MODELS, parse: parseFitWide, temperature: 0.5, json: true, maxTokens: 600 }
            : { models: HINT_MODELS, parse: parseFit, temperature: 0.5, json: true, maxTokens: 400 });
          return new Response(JSON.stringify(Object.assign({ model }, result)), { headers });
        }
        const { result, model } = await callGemini(env, OSHI_ASK[role], user, { models: HINT_MODELS, parse: parseFuriAsk, temperature: 0.8, json: true, maxTokens: 300 });
        return new Response(JSON.stringify({ ask: result, model }), { headers });
      }
      if (body.mode === "bridge") {
        const before = String(body.before || "").slice(-600);
        const after = String(body.after || "").slice(0, 400);
        const line = String(body.line || "").slice(0, 100);
        const system = `${BRIDGE_BASE}\n\nジャンル：${genre}`;
        const user = `前の場面の終わり：\n${before || "（なし）"}\n\n次の場面で起きること：${line}\n\n次の場面の書き出し：\n${after || "（なし）"}\n\nつなぎの文を出してください。`;
        const { result, model } = await callGemini(env, system, user, { models: HINT_MODELS, parse: parseBridge, temperature: 0.7 });
        return new Response(JSON.stringify({ bridge: result, model }), { headers });
      }

      if (body.mode === "hint") {
        const line = String(body.line || "").slice(0, 100);
        const draft = String(body.body || "").slice(-1500);
        const system = `${HINT_BASE}\n\nジャンル：${genre}\n\n${HINT_STAGE[stage]}`;
        let user = (story ? `ここまでの物語：\n${story}\n\n` : "")
          + `いまの段階で引いた一行：${line}\n\n生徒がいま書いている文章：\n${draft || "（まだ何も書いていない）"}\n\n問いを2つ出してください。`;
        if (avoid.length) user += `\n\n次の問いとは違う内容にしてください：\n${avoid.join("\n")}`;
        const { result, model } = await callGemini(env, system, user, { models: HINT_MODELS, parse: parseHints, temperature: 0.9 });
        return new Response(JSON.stringify({ hints: result, model }), { headers });
      }

      const system = `${BASE}\n\nジャンル：${genre}\n\n${STAGE_RULE[stage]}`;
      let user = stage === "ki"
        ? "書き出しの一文を一つだけ出してください。"
        : `ここまでの物語：\n${story}\n\n次の一文を一つだけ出してください。`;
      if (avoid.length) user += `\n\n次のものとは違う内容にしてください：\n${avoid.join("\n")}`;
      const { result, model } = await callGemini(env, system, user);
      return new Response(JSON.stringify({ line: result, model }), { headers });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 502, headers });
    }
  },
};
