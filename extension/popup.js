const $ = (id) => document.getElementById(id);
const DEFAULTS = { on: true, ytads: true, selfpromo: false, community: true };
const STATUS = {
  working: "Ищу рекламу в этом ролике…",
  nosubs: "У ролика нет субтитров, ИИ нечего читать.",
  nokey: "Нужен ключ ИИ. Вставь его ниже.",
  key: "Google не принял ключ. Проверь его ниже.",
  quota: "Бесплатный лимит ИИ пока исчерпан. Попробуй позже.",
  region: "Google не даёт Gemini в твоей стране. Нужен VPN.",
  network: "Нет связи с ИИ. Проверь интернет.",
  ai: "ИИ не ответила. Попробуй ещё раз."
};
const clock = (s) => {
  s = Math.round(s);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s % 60).padStart(2, "0");
};

const saved = await chrome.storage.local.get(["on", "ytads", "selfpromo", "community", "key", "stats"]);
for (const name in DEFAULTS) {
  $(name).checked = saved[name] ?? DEFAULTS[name];
  $(name).addEventListener("change", () => chrome.storage.local.set({ [name]: $(name).checked }));
}
$("key").value = saved.key || "";
if (saved.stats?.count) $("stats").textContent = `Пропущено вставок: ${saved.stats.count}, сэкономлено ${clock(saved.stats.seconds)}`;

function say(text, tone = "") {
  $("keymsg").textContent = text;
  $("keymsg").className = tone;
}

$("keyform").addEventListener("submit", async (e) => {
  e.preventDefault();
  const key = $("key").value.trim(), button = e.submitter;
  if (!key) {
    await chrome.storage.local.remove(["key", "hinted"]);
    return say("Ключ удалён.");
  }
  button.disabled = true;
  say("Проверяю ключ…");
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { headers: { "x-goog-api-key": key }, signal: AbortSignal.timeout(15000) });
    if (res.ok) {
      await chrome.storage.local.remove("hinted");
      await chrome.storage.local.set({ key });
      say("Ключ работает, сохранён.", "good");
    } else say(/location/i.test(await res.text()) ? STATUS.region : "Google не принял ключ. Скопируй его ещё раз целиком.", "bad");
  } catch {
    say(STATUS.network, "bad");
  }
  button.disabled = false;
});

// Текущий ролик. В браузерах, где окно открывается отдельной вкладкой, блока просто нет
let tab;
try {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
} catch {
}
const send = (msg) => chrome.tabs.sendMessage(tab.id, msg).catch(() => null);

async function refresh() {
  const s = tab && await send({ type: "status" });
  $("now").hidden = !s?.id || s.status === "idle";
  if ($("now").hidden) return;
  $("status").textContent = s.status !== "done" ? STATUS[s.status] || STATUS.ai
    : (s.segments.length ? "Реклама в этом ролике" : "Рекламы в этом ролике не нашлось") + (s.source === "ai" ? " (ИИ):" : " (база зрителей):");
  if (s.status === "done" && !s.segments.length) $("status").textContent = $("status").textContent.replace(":", "");
  $("redo").hidden = s.status === "working";
  $("list").replaceChildren(...(s.status === "done" ? s.segments : []).map((x, index) => {
    const li = document.createElement("li"), b = document.createElement("button"), t = document.createElement("b");
    t.textContent = `${clock(x.start)}–${clock(x.end)}`;
    b.append(t, x.brand || (x.kind === "selfpromo" ? "самореклама" : "реклама"));
    b.title = "Посмотреть этот кусок";
    b.addEventListener("click", () => send({ type: "seek", index }));
    li.append(b);
    return li;
  }));
}
$("redo").addEventListener("click", async () => {
  await send({ type: "redo" });
  refresh();
});
await refresh();
setInterval(refresh, 1500);
