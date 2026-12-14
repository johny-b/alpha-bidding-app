// Puts the texts of config.js into the page (runs synchronously at the end of <body>, before the app module).
(function () {
  const C = window.SITE_CONFIG || {};
  const set = (id, text) => { const e = document.getElementById(id); if (e && text) e.textContent = text; };
  if (C.title) document.title = C.title;
  set("site-title", C.title);
  set("site-tagline", C.tagline);
  if (C.networkLine && !/[{]/.test(C.networkLine)) set("meta", C.networkLine); // with {deals} / {label}: filled in by app.js
  set("net-title", C.networkSwitch);
  const modes = C.modes || {};
  document.querySelectorAll(".mode-btn").forEach((b) => { if (modes[b.dataset.mode]) b.textContent = modes[b.dataset.mode]; });
  // optional footer links (only http(s) URLs are linked)
  const safe = (u) => (typeof u === "string" && /^https?:\/\//i.test(u.trim()) ? u.trim() : null);
  const box = document.getElementById("foot-links");
  if (!box) return;
  const parts = [];
  const link = (text, url) => { const a = document.createElement("a"); a.textContent = text; a.href = url; a.rel = "noopener"; return a; };
  if (C.authorName) {
    const s = document.createElement("span");
    s.append("By ", safe(C.authorUrl) ? link(C.authorName, safe(C.authorUrl)) : C.authorName);
    parts.push(s);
  }
  if (safe(C.sourceUrl)) parts.push(link("Source code", safe(C.sourceUrl)));
  parts.forEach((p, i) => { if (i) box.append(" · "); box.append(p); });
  box.hidden = parts.length === 0;
})();
