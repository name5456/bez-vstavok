(() => {
  const SKIP_BACK_MARGIN = 1.5;
  let id = "", segments = [], status = "idle", source = "", ignored = new Set(), lastTime = -1, ownSeek = false;
  let settings = { on: true, ytads: true, selfpromo: false };

  const player = () => document.querySelector("#movie_player");
  const video = () => player()?.querySelector("video");
  const adPlaying = () => !!player()?.matches(".ad-showing, .ad-interrupting");
  const active = () => segments.filter((s) => s.kind === "sponsor" || settings.selfpromo);
  const currentId = () => (location.pathname === "/watch" ? new URLSearchParams(location.search).get("v") || "" : "");
  const clock = (s) => {
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = String(s % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
  };

  async function ask(msg) {
    const r = await chrome.runtime.sendMessage(msg);
    if (!r || r.error) throw new Error(r?.error || "ai");
    return r.value;
  }

  // ---------- Субтитры ----------

  // «Показать расшифровку»: тот же запрос, что делает сам YouTube
  async function fromPanel(vid) {
    const page = [...document.scripts].map((s) => s.textContent.match(/"INNERTUBE_CLIENT_VERSION":"([\d.]+)"/)?.[1]).find(Boolean);
    const res = await fetch("/youtubei/v1/get_panel?prettyPrint=false", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        context: { client: { clientName: "WEB", clientVersion: page || "2.20261222.00.00", hl: document.documentElement.lang || "ru" } },
        panelId: "PAmodern_transcript_view",
        params: btoa("\xaa\x09\x0f\x0a\x0b" + vid + "\x18\x04")
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) return [];
    const lines = [];
    (function walk(node) {
      if (!node || typeof node !== "object") return;
      const t = node.transcriptSegmentViewModel;
      if (t) {
        const text = t.simpleText || t.text?.content || "";
        if (text && /^[\d:]+$/.test(t.timestamp)) lines.push([t.timestamp.split(":").reduce((a, x) => a * 60 + +x, 0), text]);
        return;
      }
      for (const k in node) walk(node[k]);
    })(await res.json());
    return lines;
  }

  // Запасной путь: субтитры, которые уже загрузил плеер
  async function fromPlayer(vid) {
    const used = performance.getEntriesByType("resource").map((e) => e.name).filter((n) => n.includes("/api/timedtext") && n.includes(vid)).at(-1);
    if (!used) return [];
    const url = new URL(used);
    url.searchParams.set("fmt", "json3");
    const text = await (await fetch(url, { signal: AbortSignal.timeout(15000) })).text();
    if (!text) return [];
    return (JSON.parse(text).events || [])
      .map((e) => [e.tStartMs / 1000, (e.segs || []).map((s) => s.utf8).join("").replace(/\s+/g, " ").trim()])
      .filter(([, t]) => t);
  }

  async function transcript(vid) {
    for (const read of [fromPanel, fromPlayer]) {
      try {
        const lines = await read(vid);
        if (lines.length > 3) return lines;
      } catch {
      }
    }
    return [];
  }

  // ---------- Поиск рекламы ----------

  async function start(vid, fresh) {
    id = vid;
    segments = [];
    source = "";
    ignored = new Set();
    lastTime = -1;
    drawMarks();
    document.querySelector(".bv-toast")?.remove();
    if (!vid || !settings.on) return void (status = "idle");
    status = "working";
    try {
      let found = fresh ? null : await ask({ type: "known", id: vid });
      if (id !== vid) return;
      if (!found) {
        const lines = await transcript(vid);
        if (id !== vid) return;
        if (!lines.length) return void (status = "nosubs");
        found = await ask({ type: "analyze", id: vid, lines });
        if (id !== vid) return;
      }
      segments = found.segments;
      source = found.source;
      status = "done";
      drawMarks();
    } catch (e) {
      if (id !== vid) return;
      status = e.message;
      if (status === "nokey" || status === "key") hintKey();
    }
  }

  async function hintKey() {
    for (let i = 0; i < 20 && !player(); i++) await new Promise((r) => setTimeout(r, 500));
    if (!player() || (status !== "nokey" && status !== "key")) return;
    const { hinted } = await chrome.storage.local.get("hinted");
    if (hinted === status) return;
    await chrome.storage.local.set({ hinted: status });
    toast(status === "nokey" ? "«Без вставок»: добавь ключ ИИ в настройках расширения" : "«Без вставок»: ключ ИИ не подошёл, проверь его в настройках");
  }

  // ---------- Плеер ----------

  function seek(v, time) {
    ownSeek = true;
    v.currentTime = lastTime = time;
  }

  function onTime(e) {
    const v = e.target;
    if (v !== video() || !settings.on || adPlaying() || currentId() !== id) return;
    const t = v.currentTime;
    lastTime = t;
    if (v.seeking) return;
    const s = active().find((x) => t >= x.start && t < x.end - 0.5 && !ignored.has(x));
    if (!s) return;
    const end = Math.min(s.end, v.duration - 0.1);
    if (end <= t) return;
    seek(v, end);
    ask({ type: "skipped", seconds: Math.round(end - t) }).catch(() => {});
    toast(`Реклама пропущена${s.brand ? ": " + s.brand : ""} · ${clock(end - t)}`, () => {
      ignored.add(s);
      seek(v, s.start);
    });
  }

  // Зритель сам перемотал внутрь рекламы: значит, хочет её посмотреть
  function onSeeking(e) {
    const v = e.target;
    if (v !== video() || adPlaying()) return;
    if (ownSeek) return void (ownSeek = false);
    if (lastTime < 2) return;
    const s = active().find((x) => v.currentTime > x.start + SKIP_BACK_MARGIN && v.currentTime < x.end);
    if (s) ignored.add(s);
  }

  document.addEventListener("timeupdate", onTime, true);
  document.addEventListener("seeking", onSeeking, true);

  // ---------- Реклама самого YouTube ----------

  // Рекламу не перематываем и не жмём кнопку скриптом: YouTube такие нажатия не засчитывает.
  // Она идёт без звука на 16x, а «Пропустить» нажимает background.js настоящим кликом
  const AD_RATE = 16;
  const SKIP_BUTTON = ".ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button";
  let ad = null, rate = 1, watched = null;
  const adObserver = new MutationObserver(adTick);

  function skipPoint() {
    if (!settings.on || !settings.ytads || !adPlaying()) return null;
    for (const b of player().querySelectorAll(SKIP_BUTTON)) {
      const r = b.getBoundingClientRect();
      if (b.disabled || r.width < 8 || r.height < 8) continue;
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      // Кнопка должна быть верхней в этой точке, иначе клик откроет сайт рекламодателя
      if (b.contains(document.elementFromPoint(x, y))) return { x, y };
    }
    return null;
  }

  function adTick() {
    const p = player(), v = video();
    if (p !== watched) {
      adObserver.disconnect();
      if (p) adObserver.observe(p, { attributes: true, attributeFilter: ["class"] });
      watched = p;
    }
    if (!v) return;
    if (!adPlaying() || !settings.on || !settings.ytads) {
      if (ad) endAd(v);
      if (!adPlaying()) rate = v.playbackRate;
      return;
    }
    if (!ad) ad = { unmute: !v.muted, src: "", clicks: 0, clickedAt: 0 };
    const src = v.currentSrc + v.duration;
    if (src !== ad.src) Object.assign(ad, { src, clicks: 0 });
    if (!v.muted) v.muted = true;
    if (v.playbackRate !== AD_RATE) v.playbackRate = AD_RATE;
    if (ad.clicks < 3 && Date.now() - ad.clickedAt > 1500 && skipPoint()) {
      ad.clicks++;
      ad.clickedAt = Date.now();
      ask({ type: "clickSkip" }).catch(() => {});
    }
  }

  function endAd(v) {
    if (ad.unmute) v.muted = false;
    if (v.playbackRate === AD_RATE) v.playbackRate = rate;
    ad = null;
  }
  addEventListener("pagehide", () => ad && video() && endAd(video()));

  let toastTimer;
  function toast(text, undo) {
    const root = player();
    if (!root) return;
    root.querySelector(".bv-toast")?.remove();
    const box = document.createElement("div");
    box.className = "bv-toast";
    box.setAttribute("role", "status");
    const label = document.createElement("span");
    label.textContent = text;
    box.append(label);
    if (undo) {
      const b = document.createElement("button");
      b.textContent = "Вернуть";
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        undo();
        box.remove();
      });
      box.append(b);
    }
    root.append(box);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.remove(), 6000);
  }

  function drawMarks() {
    const bar = player()?.querySelector(".ytp-progress-bar");
    const total = video()?.duration;
    bar?.querySelector(".bv-marks")?.remove();
    if (!bar || !settings.on || !active().length || !(total > 0) || !isFinite(total) || adPlaying()) return;
    const box = document.createElement("div");
    box.className = "bv-marks";
    for (const s of active()) {
      const m = document.createElement("i");
      m.style.left = (s.start / total) * 100 + "%";
      m.style.width = ((Math.min(s.end, total) - s.start) / total) * 100 + "%";
      box.append(m);
    }
    bar.append(box);
  }

  // ---------- Связь с окном настроек ----------

  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (msg?.type === "status") reply({ id, status, source, segments: active() });
    else if (msg?.type === "seek") {
      const s = active()[msg.index], v = video();
      if (s && v) {
        ignored.add(s);
        seek(v, s.start);
      }
      reply({});
    } else if (msg?.type === "skipPoint") reply(skipPoint());
    else if (msg?.type === "redo") {
      start(id, true);
      reply({});
    }
  });

  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== "local") return;
    if (c.ytads) settings.ytads = c.ytads.newValue;
    if (c.selfpromo) settings.selfpromo = c.selfpromo.newValue;
    if (c.on) {
      settings.on = c.on.newValue;
      start(currentId());
    } else if (c.key?.newValue && status !== "done") start(currentId());
    drawMarks();
  });

  chrome.storage.local.get(["on", "ytads", "selfpromo"]).then((s) => {
    settings = { ...settings, ...s };
    const tick = () => {
      if (currentId() !== id) start(currentId());
      else if (active().length && !player()?.querySelector(".bv-marks")) drawMarks();
    };
    document.addEventListener("yt-navigate-finish", tick);
    setInterval(tick, 1000);
    setInterval(adTick, 200);
    adTick();
    tick();
  });
})();
