"use strict";
// 学習モードの○×。問題データと学習履歴はこのブラウザの IndexedDB に保存する。
// 履歴の構造は src/schema_user.sql に合わせる。問題パックを読み直しても履歴は消さない。

const DB_NAME = "shinkyu";
const $ = (id) => document.getElementById(id);

// iPhone では自信度を聞かず、すぐ○×を押せる(復習の計算は「普通」として扱い、履歴の自信度は空にする)。
// ?simple=1 を付けると、PC でも同じ表示になる(動作確認用)。
const askConfidence = !(/iPhone/.test(navigator.userAgent) || new URLSearchParams(location.search).has("simple"));

let db;
let data = null;            // 問題パックから組み立てた索引
let attempts = [];          // 回答履歴(古い順)
let states = new Map();     // 知識ID → 復習予定
let session = null;

// ---------- 保存 ----------

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDb() {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore("pack");
    req.result.createObjectStore("attempt", { keyPath: "id" });
    req.result.createObjectStore("knowledge_state", { keyPath: "knowledge_id" });
    req.result.createObjectStore("meta");
  };
  return request(req);
}

const getAll = (store) => request(db.transaction(store).objectStore(store).getAll());
const getOne = (store, key) => request(db.transaction(store).objectStore(store).get(key));

function write(stores, fill) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, "readwrite");
    tx.oncomplete = resolve;
    tx.onerror = tx.onabort = () => reject(tx.error);
    fill(tx);
  });
}

async function deviceId() {
  let id = await getOne("meta", "device_id");
  if (!id) {
    id = crypto.randomUUID();
    await write(["meta"], (tx) => tx.objectStore("meta").put(id, "device_id"));
  }
  return id;
}

// ---------- 問題データ ----------

function group(rows, key) {
  const map = new Map();
  for (const row of rows) {
    const k = row[key];
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(row);
  }
  return map;
}

// 出題基準の項目ID: 「2026:生理学:循環/血圧/…」。科目名のない古い形式「2026:循環/血圧/…」は生理学として読む
function normalizeNodeId(id) {
  const parts = id.split(":");
  return parts.length >= 3 ? id : `${parts[0]}:生理学:${parts.slice(1).join(":")}`;
}

function nodeParts(id) {
  const [edition, subject, ...rest] = normalizeNodeId(id).split(":");
  const path = rest.join(":");
  return { edition, subject, path, major: path.split("/")[0] };
}

const packId = (pack) => (pack.pack && pack.pack.id) || "physiology";

function buildIndex(pack) {
  const need = ["item", "item_knowledge", "knowledge", "explanation", "past_question", "past_choice", "locked_knowledge"];
  if (!pack || pack.format !== 1 || need.some((k) => !Array.isArray(pack[k]))) {
    throw new Error("このアプリで読める問題データではありません。");
  }
  const knowledge = new Map(pack.knowledge.map((k) => [k.id, { ...k, node_id: normalizeNodeId(k.node_id) }]));
  const links = group(pack.item_knowledge, "item_id");
  const locked = new Set(pack.locked_knowledge);
  const questions = new Map(pack.past_question.map((q) => [q.id, q]));
  const explanations = new Map(pack.explanation
    .filter((e) => e.target_type === "item" && e.choice_no === 0)
    .map((e) => [e.target_id, e.body]));

  const items = [];
  for (const item of pack.item) {
    if (item.kind !== "ox") continue;
    const ids = (links.get(item.id) || []).map((l) => l.knowledge_id);
    if (ids.some((id) => locked.has(id))) continue;   // 初見評価用と同じ知識は出さない
    const nodes = ids.map((id) => nodeParts(knowledge.get(id).node_id));
    items.push({ ...item, knowledgeIds: ids, topics: new Set(nodes.map((n) => n.major)),
                 subject: nodes.length ? nodes[0].subject : "" });
  }
  // 網羅状況の分母: 出題基準2026年版の小項目
  const nodes = (pack.syllabus_node || [])
    .filter((n) => n.edition === "2026" && n.level === "小")
    .map((n) => ({ id: normalizeNodeId(n.id), subject: n.subject }));
  return { id: packId(pack), subject: pack.pack ? pack.pack.subject : "生理学",
           items, knowledge, questions, explanations, nodes,
           choices: group(pack.past_choice, "question_id"), locked };
}

// 複数のパック(科目ごと・出題基準だけ)を1つの索引にまとめる
function mergeIndexes(list) {
  const merged = { packs: list.map((x) => ({ id: x.id, subject: x.subject, ox: x.items.length, nodes: x.nodes.length })),
                   items: [], knowledge: new Map(), questions: new Map(), explanations: new Map(),
                   choices: new Map(), nodes: new Map() };
  for (const x of list) {
    merged.items.push(...x.items);
    for (const [k, v] of x.knowledge) merged.knowledge.set(k, v);
    for (const [k, v] of x.questions) merged.questions.set(k, v);
    for (const [k, v] of x.explanations) merged.explanations.set(k, v);
    for (const [k, v] of x.choices) merged.choices.set(k, v);
    for (const n of x.nodes) merged.nodes.set(n.id, n);
  }
  return merged;
}

const SUBJECT_ORDER = ["医療概論", "衛生学・公衆衛生学", "関係法規", "解剖学", "生理学", "病理学概論", "臨床医学総論",
  "臨床医学各論", "リハビリテーション医学", "東洋医学概論", "経絡経穴概論", "東洋医学臨床論", "はり理論", "きゅう理論"];
const subjectRank = (name) => (SUBJECT_ORDER.includes(name) ? SUBJECT_ORDER.indexOf(name) : SUBJECT_ORDER.length);

// 科目ごとに、小項目のうち知識(○×・4択・カードの元になる)が結びついている項目の数を数える
function coverage() {
  const covered = new Set([...data.knowledge.values()].map((k) => k.node_id));
  const bySubject = new Map();
  for (const node of data.nodes.values()) {
    const { path, major } = nodeParts(node.id);
    if (!bySubject.has(node.subject)) bySubject.set(node.subject, { total: 0, covered: 0, majors: new Map() });
    const entry = bySubject.get(node.subject);
    if (!entry.majors.has(major)) entry.majors.set(major, { total: 0, covered: 0 });
    const hit = covered.has(node.id) ? 1 : 0;
    entry.total++; entry.covered += hit;
    entry.majors.get(major).total++; entry.majors.get(major).covered += hit;
  }
  return [...bySubject.entries()].sort((a, b) => subjectRank(a[0]) - subjectRank(b[0]));
}

// ---------- 復習予定 ----------

function nextState(old, knowledgeId, correct, confidence, now) {
  const prev = old || { understanding: 0, interval_days: 0 };
  let days = 1;
  if (correct) {
    if (confidence === 1) days = 2;
    else days = Math.max(prev.interval_days, 2) * (confidence === 3 ? 2.5 : 2);
  }
  let understanding = prev.understanding;
  if (!correct) understanding = Math.max(0, understanding - 1);
  else if (confidence > 1) understanding = Math.min(5, understanding + 1);
  return {
    knowledge_id: knowledgeId,
    understanding,
    last_studied_at: now.toISOString(),
    due_at: new Date(now.getTime() + days * 86400000).toISOString(),
    interval_days: days,
  };
}

const localDay = (date) => new Date(date).toLocaleDateString("sv-SE");

// 期限は日単位で判定する(翌日の朝から復習できるように)
function isDue(item) {
  const today = localDay(Date.now());
  return item.knowledgeIds.some((id) => states.has(id) && localDay(states.get(id).due_at) <= today);
}

function lastAttempts() {
  return new Map(attempts.map((a) => [a.target_id, a]));
}

// ---------- 出題 ----------

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function selectItems(topic, order, count, subject = "") {
  const last = lastAttempts();
  let pool = shuffle(data.items.filter((i) => (!subject || i.subject === subject) && (!topic || i.topics.has(topic))));
  if (order === "unseen") pool = pool.filter((i) => !last.has(i.id));
  if (order === "wrong") pool = pool.filter((i) => last.has(i.id) && !last.get(i.id).is_correct);
  if (order === "due") pool = pool.filter(isDue);
  if (order === "recommended") {
    const rank = (i) => (isDue(i) ? 0 : last.has(i.id) ? 2 : 1);
    pool.sort((a, b) => rank(a) - rank(b));
  }
  // 同じ知識の問題は1回の出題に1問まで(先の問題が後の答えになるため)
  const used = new Set();
  const chosen = [];
  for (const item of pool) {
    if (item.knowledgeIds.some((id) => used.has(id))) continue;
    item.knowledgeIds.forEach((id) => used.add(id));
    chosen.push(item);
    if (chosen.length === count) break;
  }
  return shuffle(chosen);
}

// ---------- 画面 ----------

function show(id) {
  for (const section of ["home", "quiz", "finish"]) $(section).hidden = section !== id;
  window.scrollTo(0, 0);
}

function fail(error) {
  $("error").textContent = `エラー: ${error && error.message ? error.message : error}`;
  $("error").hidden = false;
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function rate(list) {
  if (!list.length) return "-";
  const ok = list.filter((a) => a.is_correct).length;
  return `${Math.round((ok / list.length) * 100)}% (${ok}/${list.length})`;
}

function percent(covered, total) {
  return total ? `${Math.round((covered / total) * 100)}%` : "-";
}

function renderCoverage() {
  const box = $("coverage");
  box.replaceChildren();
  const rows = data ? coverage() : [];
  if (!rows.length) return;
  box.append(el("h2", "網羅状況(出題基準2026年版の小項目)"));
  box.append(el("p", "「知識あり」は、その項目に結びついた知識が1件以上ある項目です。問題の質ではなく、範囲に触れているかを示します。", "note"));
  const table = document.createElement("table");
  const head = table.insertRow();
  for (const text of ["科目", "知識あり", "小項目", "割合"]) head.append(el("th", text));
  let covered = 0, total = 0;
  for (const [name, entry] of rows) {
    const row = table.insertRow();
    row.append(el("th", name), el("td", String(entry.covered)), el("td", String(entry.total)),
               el("td", percent(entry.covered, entry.total)));
    covered += entry.covered; total += entry.total;
  }
  const sum = table.insertRow();
  sum.append(el("th", "全体"), el("td", String(covered)), el("td", String(total)), el("td", percent(covered, total)));
  box.append(table);
  for (const [name, entry] of rows) {
    const details = document.createElement("details");
    details.append(el("summary", `${name}の大項目別`));
    const inner = document.createElement("table");
    for (const [major, m] of entry.majors) {
      const row = inner.insertRow();
      row.append(el("th", major), el("td", `${m.covered} / ${m.total}`), el("td", percent(m.covered, m.total)));
    }
    details.append(inner);
    box.append(details);
  }
}

function renderTopics() {
  const subject = $("subject").value;
  const select = $("topic");
  const current = select.value;
  select.replaceChildren(new Option("すべて", ""));
  const topics = new Set(data.items.filter((i) => !subject || i.subject === subject).flatMap((i) => [...i.topics]));
  for (const topic of [...topics].sort()) select.add(new Option(topic, topic));
  select.value = current;
  if (select.selectedIndex < 0) select.value = "";
}

function renderHome() {
  const box = $("summary");
  box.replaceChildren();
  $("setup").hidden = !data;
  renderCoverage();
  if (!data) return;

  const last = lastAttempts();
  const table = document.createElement("table");
  for (const [name, value] of [
    ["出題できる○×", `${data.items.length}問`],
    ["回答した問題", `${data.items.filter((i) => last.has(i.id)).length}問`],
    ["復習の期限が来た問題", `${data.items.filter(isDue).length}問`],
    ["初めて解いたときの正答率", rate(attempts.filter((a) => a.is_first_seen))],
    ["2回目以降の正答率", rate(attempts.filter((a) => !a.is_first_seen))],
  ]) {
    const row = table.insertRow();
    row.append(el("th", name), el("td", value));
  }
  box.append(el("h2", "学習状況"), table);

  const subjectSelect = $("subject");
  const subject = subjectSelect.value;
  subjectSelect.replaceChildren(new Option("すべて", ""));
  const subjects = [...new Set(data.items.map((i) => i.subject))].sort((a, b) => subjectRank(a) - subjectRank(b));
  for (const name of subjects) subjectSelect.add(new Option(name, name));
  subjectSelect.value = subject;
  if (subjectSelect.selectedIndex < 0) subjectSelect.value = "";
  renderTopics();

  const names = data.packs.map((p) => (p.subject ? `${p.subject}(○× ${p.ox}問)` : `出題基準(${p.nodes}項目)`));
  $("pack-info").textContent = `読み込み済み: ${names.join("、")}。同じ科目のファイルを選ぶと入れ替わります。学習履歴は残ります。`;
  $("setup-message").textContent = "";
}

function renderQuestion() {
  const item = session.items[session.index];
  session.confidence = null;
  session.answered = false;
  session.shownAt = performance.now();
  $("progress").textContent = `${session.index + 1} / ${session.items.length}`;
  $("stem").textContent = item.stem;
  $("answer-area").hidden = false;
  $("result").hidden = true;
  document.querySelectorAll("[data-confidence]").forEach((b) => b.setAttribute("aria-pressed", "false"));
  document.querySelectorAll("[data-answer]").forEach((b) => (b.disabled = askConfidence));
  $("confidence-box").hidden = !askConfidence;
  $("answer-label").textContent = askConfidence ? "2. 正誤 (キー O・X)" : "正誤";
}

function chooseConfidence(value) {
  if (!askConfidence || !session || session.answered) return;
  session.confidence = value;
  document.querySelectorAll("[data-confidence]").forEach((b) =>
    b.setAttribute("aria-pressed", String(Number(b.dataset.confidence) === value)));
  document.querySelectorAll("[data-answer]").forEach((b) => (b.disabled = false));
}

async function answer(chosen) {
  if (!session || session.answered || (askConfidence && !session.confidence)) return;
  session.answered = true;
  const confidence = askConfidence ? session.confidence : null;   // 聞いていないときは空(普通とは区別する)
  const item = session.items[session.index];
  const now = new Date();
  const correct = chosen === item.answer;
  const attempt = {
    id: crypto.randomUUID(),
    device_id: session.deviceId,
    target_id: item.id,
    mode: "学習",
    answered_at: now.toISOString(),
    chosen,
    is_correct: correct ? 1 : 0,
    is_first_seen: attempts.some((a) => a.target_id === item.id) ? 0 : 1,
    seconds: Math.round((performance.now() - session.shownAt) / 100) / 10,
    confidence,
  };
  const updated = item.knowledgeIds.map((id) => nextState(states.get(id), id, correct, confidence || 2, now));
  try {
    await write(["attempt", "knowledge_state"], (tx) => {
      tx.objectStore("attempt").add(attempt);
      updated.forEach((s) => tx.objectStore("knowledge_state").put(s));
    });
  } catch (error) {
    session.answered = false;
    fail(error);
    return;
  }
  attempts.push(attempt);
  updated.forEach((s) => states.set(s.knowledge_id, s));
  if (correct) session.correct++;
  renderResult(item, correct);
}

// 根拠は知識ごとの記録。この問題に元の過去問の枠が出ないときは、公式正答による裏づけが
// 「この問題」ではなく「同じ知識の別の過去問」のものだと分かる書き方にする。
function basisText(knowledge, hasOrigin) {
  const basis = !hasOrigin && knowledge.basis.startsWith("公式正答")
    ? knowledge.basis.replace("公式正答", "同じ知識の別の公式過去問の正答")
    : knowledge.basis;
  return `${knowledge.statement}(根拠: ${basis}・${knowledge.evidence_status})`;
}

function renderResult(item, correct) {
  $("answer-area").hidden = true;
  $("result").hidden = false;
  const mark = item.answer === "正" ? "○(正しい)" : "×(誤り)";
  $("verdict").textContent = `${correct ? "正解" : "不正解"}。この文は ${mark}`;
  $("verdict").className = `verdict ${correct ? "ok" : "ng"}`;
  $("explanation").textContent = data.explanations.get(item.id) || "解説はありません。";
  const q = item.origin_question_id && data.questions.get(item.origin_question_id);
  $("origin").hidden = !q || q.holdout === 1;
  $("knowledge").replaceChildren(...item.knowledgeIds.map((id) =>
    el("li", basisText(data.knowledge.get(id), !$("origin").hidden))));

  if (!$("origin").hidden) {
    $("origin-title").textContent = `元になった公式過去問: 第${q.exam_no}回 問${q.number}(選択肢${item.origin_choice_no}から作成)`;
    $("origin-case").textContent = q.case_text || "";
    $("origin-stem").textContent = q.stem;
    const accepted = [];
    $("origin-choices").replaceChildren(...data.choices.get(q.id)
      .sort((a, b) => a.no - b.no)
      .map((c) => {
        if (c.is_accepted) accepted.push(c.no);
        return el("li", c.body, c.is_accepted ? "accepted" : "");
      }));
    $("origin-answer").textContent = `公式正答: ${accepted.join("・")}`;
  }
  $("next").focus();
}

function next() {
  if (!session || !session.answered) return;
  session.index++;
  if (session.index < session.items.length) {
    renderQuestion();
    return;
  }
  $("finish-summary").textContent = `${session.items.length}問中 ${session.correct}問正解。`;
  session = null;
  show("finish");
}

function goHome() {
  session = null;
  renderHome();
  show("home");
}

async function start(event) {
  event.preventDefault();
  const items = selectItems($("topic").value, $("order").value, Number($("count").value), $("subject").value);
  if (!items.length) {
    $("setup-message").textContent = "この条件に合う問題はありません。";
    return;
  }
  session = { items, index: 0, correct: 0, deviceId: await deviceId() };
  show("quiz");
  renderQuestion();
}

// 科目ごとのパックを IndexedDB に保存する(キー "pack:ID")。古い単一ファイル(キー "current")は移す
async function migrateLegacy() {
  const legacy = await getOne("pack", "current");
  if (!legacy) return;
  await write(["pack"], (tx) => {
    tx.objectStore("pack").put(legacy, `pack:${packId(legacy)}`);
    tx.objectStore("pack").delete("current");
  });
}

async function loadStoredPacks() {
  await migrateLegacy();
  const stored = await getAll("pack");
  data = stored.length ? mergeIndexes(stored.map(buildIndex)) : null;
}

async function loadFile() {
  const files = [...$("pack-file").files];
  if (!files.length) return;
  $("error").hidden = true;
  try {
    const packs = [];
    for (const file of files) {
      const pack = JSON.parse(await file.text());
      buildIndex(pack);   // 読めるか確かめてから保存する
      packs.push(pack);
    }
    await write(["pack"], (tx) => packs.forEach((pack) => tx.objectStore("pack").put(pack, `pack:${packId(pack)}`)));
    await loadStoredPacks();
    renderHome();
  } catch (error) {
    fail(error);
  }
}

document.addEventListener("keydown", (event) => {
  if (!session || event.ctrlKey || event.metaKey || event.altKey) return;
  const key = event.key.toLowerCase();
  if (["1", "2", "3"].includes(key)) chooseConfidence(Number(key));
  else if (key === "o") answer("正");
  else if (key === "x") answer("誤");
  else if (key === "enter" && session.answered) {
    event.preventDefault();   // 「次へ」ボタンの二重発火を防ぐ
    next();
  }
});

$("pack-file").addEventListener("change", loadFile);
$("subject").addEventListener("change", renderTopics);
$("setup").addEventListener("submit", (e) => start(e).catch(fail));
$("next").addEventListener("click", next);
$("quit").addEventListener("click", goHome);
$("back").addEventListener("click", goHome);
document.querySelectorAll("[data-confidence]").forEach((b) =>
  b.addEventListener("click", () => chooseConfidence(Number(b.dataset.confidence))));
document.querySelectorAll("[data-answer]").forEach((b) =>
  b.addEventListener("click", () => answer(b.dataset.answer)));

// ---------- オフライン ----------

// アプリ本体を端末に保存し、通信なしで開けるようにする(sw.js)。登録に失敗しても学習は続けられる。
async function setupOffline() {
  const box = $("offline");
  const lines = [];
  if (!("serviceWorker" in navigator)) {
    box.textContent = "このブラウザ、または http の接続では、オフライン保存を使えません(https か localhost が必要)。";
    return;
  }
  try {
    await navigator.serviceWorker.register("sw.js");
    await navigator.serviceWorker.ready;
    const cached = await caches.match("index.html");
    lines.push(cached ? "アプリ本体: 端末に保存済み。機内モードでも開けます。" : "アプリ本体: 保存中です。しばらくしてから開き直してください。");
  } catch (error) {
    lines.push(`アプリ本体: 保存できませんでした(${error && error.message ? error.message : error})。`);
  }
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  let persisted = false;
  if (navigator.storage && navigator.storage.persist) {
    persisted = (await navigator.storage.persisted()) || (await navigator.storage.persist());
  }
  lines.push(persisted
    ? "学習履歴: ブラウザに消されないよう保護されています。"
    : "学習履歴: 保護は確認できていません。" + (standalone ? "" : "iPad・iPhone は、共有メニューの「ホーム画面に追加」から開いてください。"));
  box.replaceChildren(...lines.map((line) => el("span", line)).flatMap((n, i) => (i ? [document.createElement("br"), n] : [n])));
}

(async () => {
  setupOffline().catch(() => { $("offline").textContent = "オフラインの状態を確認できませんでした。"; });
  db = await openDb();
  attempts = (await getAll("attempt")).sort((a, b) => a.answered_at.localeCompare(b.answered_at));
  states = new Map((await getAll("knowledge_state")).map((s) => [s.knowledge_id, s]));
  await loadStoredPacks();
  renderHome();
  document.body.dataset.ready = "1";
})().catch(fail);
