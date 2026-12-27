import { PROMPT, SCHEMA, toText, toSegments } from "./core.js";

const API = "https://generativelanguage.googleapis.com/v1beta/models/";
// У каждой модели свой бесплатный лимит: кончился у одной, берём следующую
const MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-latest"];
const WEEK = 7 * 864e5, MAX_CACHED = 500;

class Fail extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

async function askGemini(key, lines) {
  let last = "ai";
  for (const model of MODELS) {
    let res;
    try {
      res = await fetch(`${API}${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: PROMPT }] },
          contents: [{ role: "user", parts: [{ text: toText(lines) }] }],
          generationConfig: { responseMimeType: "application/json", responseJsonSchema: SCHEMA }
        }),
        signal: AbortSignal.timeout(60000)
      });
    } catch {
      last = "network";
      continue;
    }
    if (res.ok) {
      try {
        const data = await res.json();
        const text = data.candidates[0].content.parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("");
        return toSegments(JSON.parse(text).ads, lines);
      } catch {
        last = "ai";
        continue;
      }
    }
    const body = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403 || /API_KEY_INVALID|API key/i.test(body)) throw new Fail("key");
    if (/location is not supported/i.test(body)) throw new Fail("region");
    last = res.status === 429 ? "quota" : "ai";
  }
  throw new Fail(last);
}

// SponsorBlock: база отметок зрителей. Уходит только начало хеша, не сам ролик
async function askCommunity(id) {
  try {
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const q = new URLSearchParams({ categories: '["sponsor","selfpromo"]', actionTypes: '["skip"]' });
    const res = await fetch(`https://sponsor.ajay.app/api/skipSegments/${hash.slice(0, 4)}?${q}`, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return [];
    const mine = (await res.json()).find((v) => v.videoID === id);
    return (mine?.segments || [])
      .filter((s) => s.votes >= 0)
      .map((s) => ({ start: s.segment[0], end: s.segment[1], kind: s.category, brand: "" }))
      .sort((a, b) => a.start - b.start);
  } catch {
    return [];
  }
}

async function save(id, value) {
  await chrome.storage.local.set({ ["v:" + id]: { ...value, at: Date.now() } });
  const all = Object.entries(await chrome.storage.local.get(null)).filter(([k]) => k.startsWith("v:"));
  if (all.length > MAX_CACHED) {
    all.sort((a, b) => a[1].at - b[1].at);
    await chrome.storage.local.remove(all.slice(0, all.length - MAX_CACHED + 50).map(([k]) => k));
  }
  return value;
}

const handlers = {
  // Быстрый ответ: память или база зрителей
  async known({ id }) {
    const s = await chrome.storage.local.get(["v:" + id, "community"]);
    const hit = s["v:" + id];
    if (hit && Date.now() - hit.at < WEEK) return hit;
    if (s.community === false) return null;
    const segments = await askCommunity(id);
    return segments.some((x) => x.kind === "sponsor") ? save(id, { segments, source: "community" }) : null;
  },
  async analyze({ id, lines }) {
    const { key } = await chrome.storage.local.get("key");
    if (!key) throw new Fail("nokey");
    return save(id, { segments: await askGemini(key, lines), source: "ai" });
  },
  async skipped({ seconds }) {
    const { stats = { count: 0, seconds: 0 } } = await chrome.storage.local.get("stats");
    await chrome.storage.local.set({ stats: { count: stats.count + 1, seconds: stats.seconds + seconds } });
  },
  clickSkip: (msg, sender) => clickSkip(sender.tab?.id)
};

// Настоящий клик по «Пропустить»: скриптовые нажатия YouTube не засчитывает.
// Где chrome.debugger нет (браузеры на Electron), реклама просто проматывается на 16x
const clicking = new Set();
async function clickSkip(tabId) {
  if (!tabId || !chrome.debugger?.attach || clicking.has(tabId)) return false;
  clicking.add(tabId);
  const target = { tabId };
  const point = () => chrome.tabs.sendMessage(tabId, { type: "skipPoint" }, { frameId: 0 });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let attached = false;
  try {
    await chrome.debugger.attach(target, "1.3");
    attached = true;
    // Полоса «начал отладку» сдвигает страницу: ждём, пока кнопка встанет на место
    let a = await point(), b = null;
    for (let i = 0; i < 12 && a; i++) {
      await wait(80);
      b = await point();
      if (b && Math.abs(a.x - b.x) < 1 && Math.abs(a.y - b.y) < 1) break;
      a = b;
      b = null;
    }
    if (!b) return false;
    const mouse = (type, extra) => chrome.debugger.sendCommand(target, "Input.dispatchMouseEvent", { type, x: b.x, y: b.y, ...extra });
    const press = { button: "left", clickCount: 1 };
    await Promise.race([
      (async () => {
        await mouse("mouseMoved");
        await mouse("mousePressed", { ...press, buttons: 1 });
        await mouse("mouseReleased", press);
      })(),
      wait(2000)
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (attached) await chrome.debugger.detach(target).catch(() => {});
    clicking.delete(tabId);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const run = Object.hasOwn(handlers, msg?.type) && handlers[msg.type];
  if (!run) return;
  run(msg, sender).then((value) => reply({ value }), (e) => reply({ error: e.code || "ai" }));
  return true;
});
