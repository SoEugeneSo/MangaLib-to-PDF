const $ = (id) => document.getElementById(id);

const THEME_KEY = "mangalib-theme";

/* ── DOM ── */
const mangaUrl          = $("manga-url");
const btnLoad           = $("btn-load");
const btnCancelLoad     = $("btn-cancel-load");
const mangaStatus       = $("manga-status");
const chaptersSection   = $("chapters-section");
const chapterSelect     = $("chapter-select");
const chapterUrlOverride= $("chapter-url-override");
const btnPdf            = $("btn-pdf");
const btnCancelPdf      = $("btn-cancel-pdf");
const pdfStatus         = $("pdf-status");

/* Прямая ссылка без тайтла */
const chapterUrlSolo    = $("chapter-url-solo");
const btnPdfSolo        = $("btn-pdf-solo");
const btnCancelPdfSolo  = $("btn-cancel-pdf-solo");
const pdfSoloStatus     = $("pdf-solo-status");

/* Тема */
const btnTheme          = $("btn-theme");
const iconThemeDark     = $("icon-theme-dark");
const iconThemeLight    = $("icon-theme-light");

let lastManga           = null;
let mangaLoadController = null;
let activePdfJobId      = null;
let activeSoloJobId     = null;

/* ═══ Утилиты ═══ */

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

function safeDownloadBasename(stem) {
  return String(stem || "").trim().replace(/[/\\?%*:|"<>]/g, " ").replace(/\s+/g, " ").trim() || "manga";
}

function chapterPdfTitle(mangaTitle, volume, number, chapterName) {
  const t  = (mangaTitle || "Манга").trim() || "Манга";
  const v  = String(volume  ?? "").trim();
  const n  = String(number  ?? "").trim() || "?";
  const cn = String(chapterName ?? "").trim();
  const tail = cn ? ` — ${cn}` : "";
  if (v && v !== "0") return `${t} — том ${v}, глава ${n}${tail}`;
  return `${t} — глава ${n}${tail}`;
}

function setStatus(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle("error", Boolean(isError));
}

/* ═══ Тема ═══ */

function applyTheme(t) {
  t = t === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  document.documentElement.style.colorScheme = t;
  document.querySelector('meta[name="color-scheme"]')
    ?.setAttribute("content", t === "light" ? "light dark" : "dark light");
  btnTheme?.setAttribute("aria-pressed", t === "dark" ? "true" : "false");
  const sr = btnTheme?.querySelector(".sr-only");
  if (sr) sr.textContent = t === "dark" ? "Тёмная тема" : "Светлая тема";
  if (iconThemeDark && iconThemeLight) {
    iconThemeDark.hidden = t !== "light";
    iconThemeLight.hidden = t !== "dark";
  }
}
applyTheme(localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark");

btnTheme?.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
});

/* ═══ Опрос задачи PDF ═══ */

async function waitPdfJob(jobId, statusEl, getTotal) {
  for (;;) {
    const r = await fetch(`/api/pdf/status/${encodeURIComponent(jobId)}`);
    const s = await r.json();
    if (r.status === 404) throw new Error("Задача не найдена (перезапуск сервера?).");
    if (s.state === "error") {
      const extra = s.failed_index != null ? ` (стр. ${s.failed_index + 1})` : "";
      throw new Error((s.error || "Ошибка сборки") + extra);
    }
    if (s.state === "cancelled") throw new Error(s.error || "Отменено");
    if (s.state === "done") {
      setStatus(statusEl, `Скачано ${s.total} из ${s.total}. Получаю PDF…`);
      return;
    }
    if (s.state === "building") {
      setStatus(statusEl, `Сборка PDF…`);
    } else {
      setStatus(statusEl, `Скачано ${s.done} из ${s.total} стр…`);
    }
    await delay(280);
  }
}

/* ═══ Запуск PDF-задачи и скачивание ═══ */

async function startAndDownload(urls, title, statusEl, getJobId, setJobId) {
  const startRes = await fetch("/api/pdf/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ urls, title }),
  });
  const startData = await startRes.json();
  if (!startRes.ok) throw new Error(startData.hint || startData.error || `Ошибка ${startRes.status}`);

  const { job_id: jobId, total: totalPages } = startData;
  setJobId(jobId);
  setStatus(statusEl, `Скачано 0 из ${totalPages} стр…`);

  await waitPdfJob(jobId, statusEl);

  const pdfRes = await fetch(`/api/pdf/result/${encodeURIComponent(jobId)}`);
  if (!pdfRes.ok) {
    const err = await pdfRes.json().catch(() => ({}));
    throw new Error(err.hint || err.error || `Ошибка PDF ${pdfRes.status}`);
  }
  const blob = await pdfRes.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${safeDownloadBasename(title)}.pdf`;
  a.click();
  URL.revokeObjectURL(a.href);
  setStatus(statusEl, "Готово.");
}

/* ═══ Обновление кнопок ═══ */

function updatePdfButton() {
  const hasOverride = chapterUrlOverride?.value.trim();
  const sel = chapterSelect?.selectedOptions[0];
  const canRun = hasOverride
    ? true
    : Boolean(lastManga && chapterSelect?.value && !sel?.disabled);
  btnPdf.disabled = !canRun || Boolean(activePdfJobId);
}

function updateSoloButton() {
  btnPdfSolo.disabled = !chapterUrlSolo.value.trim() || Boolean(activeSoloJobId);
}

chapterUrlOverride?.addEventListener("input", updatePdfButton);
chapterSelect?.addEventListener("change", updatePdfButton);
chapterUrlSolo.addEventListener("input", updateSoloButton);

/* ═══ Отмена ═══ */

btnCancelLoad.addEventListener("click", () => mangaLoadController?.abort());

btnCancelPdf.addEventListener("click", async () => {
  if (!activePdfJobId) return;
  try { await fetch(`/api/pdf/cancel/${encodeURIComponent(activePdfJobId)}`, { method: "POST" }); }
  catch { /* ignore */ }
});

btnCancelPdfSolo.addEventListener("click", async () => {
  if (!activeSoloJobId) return;
  try { await fetch(`/api/pdf/cancel/${encodeURIComponent(activeSoloJobId)}`, { method: "POST" }); }
  catch { /* ignore */ }
});

/* ═══ Загрузка тайтла ═══ */

btnLoad.addEventListener("click", async () => {
  const url = mangaUrl.value.trim();
  if (!url) { setStatus(mangaStatus, "Введите URL", true); return; }

  mangaLoadController?.abort();
  mangaLoadController = new AbortController();
  btnLoad.disabled = true;
  btnCancelLoad.hidden = false;
  setStatus(mangaStatus, "Загрузка списка глав…");
  chaptersSection.hidden = true;
  rangeSection.hidden = true;
  chapterSelect.innerHTML = "";
  lastManga = null;
  updatePdfButton();

  try {
    const res = await fetch("/api/manga", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
      signal: mangaLoadController.signal,
    });
    const data = await res.json();
    if (!res.ok) {
      setStatus(mangaStatus, data.hint || data.error || `Ошибка ${res.status}`, true);
      return;
    }
    lastManga = data;
    setStatus(mangaStatus, `«${data.title}» — глав: ${data.chapters.length}`);

    let firstOpenValue = null;
    for (const ch of data.chapters) {
      const opt = document.createElement("option");
      opt.value = JSON.stringify({
        slug_url: ch.slug_url,
        volume: ch.volume,
        number: ch.number,
        branch_id: ch.branch_id,
        chapter_name: ch.chapter_name || "",
      });
      const base = `Том ${ch.volume}, гл. ${ch.number}`;
      opt.textContent = ch.name ? `${base} — ${ch.name}` : base;
      opt.disabled = Boolean(ch.restricted);
      chapterSelect.appendChild(opt);
      if (!ch.restricted && firstOpenValue === null) firstOpenValue = opt.value;
    }
    if (firstOpenValue) chapterSelect.value = firstOpenValue;
    chaptersSection.hidden = data.chapters.length === 0;
    updatePdfButton();
    fillRangeSelects();
  } catch (e) {
    if (e?.name === "AbortError") { setStatus(mangaStatus, "Загрузка отменена."); return; }
    setStatus(mangaStatus, String(e.message || e), true);
  } finally {
    btnLoad.disabled = false;
    btnCancelLoad.hidden = true;
    mangaLoadController = null;
  }
});

/* ═══ Скачать одну главу (с тайтлом) ═══ */

btnPdf.addEventListener("click", async () => {
  const override = chapterUrlOverride?.value.trim();
  const path = chapterSelect.value;
  if (!override && (!path || !lastManga)) return;

  btnPdf.disabled = true;
  activePdfJobId = null;
  btnCancelPdf.hidden = false;
  setStatus(pdfStatus, "Запрашиваю страницы…");

  try {
    let chapterPayload;
    try { chapterPayload = path ? JSON.parse(path) : null; } catch { chapterPayload = null; }

    const body = override ? { manga_url: override } : { chapter: chapterPayload };
    const pagesRes = await fetch("/api/pages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const pagesData = await pagesRes.json();
    if (!pagesRes.ok) {
      setStatus(pdfStatus, pagesData.hint || pagesData.error || `Ошибка ${pagesRes.status}`, true);
      return;
    }
    const urls = pagesData.urls || [];
    if (!urls.length) { setStatus(pdfStatus, "Нет изображений", true); return; }

    const vol  = pagesData.volume ?? chapterPayload?.volume;
    const num  = pagesData.number ?? chapterPayload?.number;
    const cn   = (pagesData.chapter_name || chapterPayload?.chapter_name || "").trim();
    const title = chapterPdfTitle(
      (override ? pagesData.manga_title : null) || lastManga?.title || "Манга",
      vol, num, cn
    );

    await startAndDownload(urls, title, pdfStatus, () => {}, (id) => { activePdfJobId = id; });
  } catch (e) {
    setStatus(pdfStatus, String(e.message || e), true);
  } finally {
    activePdfJobId = null;
    btnCancelPdf.hidden = true;
    updatePdfButton();
  }
});

/* ═══ Скачать главу по прямой ссылке (без тайтла) ═══ */

btnPdfSolo.addEventListener("click", async () => {
  const url = chapterUrlSolo.value.trim();
  if (!url) return;

  btnPdfSolo.disabled = true;
  activeSoloJobId = null;
  btnCancelPdfSolo.hidden = false;
  setStatus(pdfSoloStatus, "Запрашиваю страницы…");

  try {
    const pagesRes = await fetch("/api/pages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ manga_url: url }),
    });
    const pagesData = await pagesRes.json();
    if (!pagesRes.ok) {
      setStatus(pdfSoloStatus, pagesData.hint || pagesData.error || `Ошибка ${pagesRes.status}`, true);
      return;
    }
    const urls = pagesData.urls || [];
    if (!urls.length) { setStatus(pdfSoloStatus, "Нет изображений", true); return; }

    const title = chapterPdfTitle(
      pagesData.manga_title || "Манга",
      pagesData.volume, pagesData.number, pagesData.chapter_name || ""
    );

    await startAndDownload(urls, title, pdfSoloStatus, () => {}, (id) => { activeSoloJobId = id; });
  } catch (e) {
    setStatus(pdfSoloStatus, String(e.message || e), true);
  } finally {
    activeSoloJobId = null;
    btnCancelPdfSolo.hidden = true;
    updateSoloButton();
  }
});

updatePdfButton();
updateSoloButton();

/* ═══════════════════════════════════════════════
   ДИАПАЗОН ГЛАВ — ОДИН PDF
   ═══════════════════════════════════════════════ */

const rangeSection      = $("range-section");
const rangeFrom         = $("range-from");
const rangeTo           = $("range-to");
const btnRangePdf       = $("btn-range-pdf");
const btnCancelRangePdf = $("btn-cancel-range-pdf");
const rangeProgressWrap = $("range-progress-wrap");
const rangeProgressBar  = $("range-progress-bar");
const rangeStatus       = $("range-status");

let activeRangeJobId = null;
let rangeCancelled   = false;

function fillRangeSelects() {
  if (!lastManga) return;
  const opts = Array.from(chapterSelect.options);
  [rangeFrom, rangeTo].forEach((sel) => {
    sel.innerHTML = "";
    opts.forEach((o) => sel.appendChild(o.cloneNode(true)));
  });
  const avail = opts.filter((o) => !o.disabled);
  if (avail.length) {
    rangeFrom.value = avail[0].value;
    rangeTo.value   = avail[avail.length - 1].value;
  }
  rangeSection.hidden = false;
  updateRangeButton();
}

function updateRangeButton() {
  const allOpts = Array.from(rangeFrom.options);
  const fi = allOpts.findIndex((o) => o.value === rangeFrom.value);
  const ti = allOpts.findIndex((o) => o.value === rangeTo.value);
  btnRangePdf.disabled = !lastManga || fi < 0 || ti < fi || Boolean(activeRangeJobId);
}

rangeFrom.addEventListener("change", updateRangeButton);
rangeTo.addEventListener("change", updateRangeButton);

btnCancelRangePdf.addEventListener("click", async () => {
  rangeCancelled = true;
  if (activeRangeJobId) {
    try { await fetch(`/api/pdf/cancel/${encodeURIComponent(activeRangeJobId)}`, { method: "POST" }); }
    catch { /* ignore */ }
  }
});

function setRangeProgress(done, total, text, isError) {
  rangeProgressBar.style.width = `${total > 0 ? Math.min(Math.round(done / total * 100), 100) : 0}%`;
  setStatus(rangeStatus, text, Boolean(isError));
}

async function waitRangeJob(jobId, totalPages) {
  for (;;) {
    if (rangeCancelled) throw new Error("Отменено");
    const r = await fetch(`/api/pdf/status/${encodeURIComponent(jobId)}`);
    const s = await r.json();
    if (r.status === 404) throw new Error("Задача не найдена.");
    if (s.state === "error") {
      const extra = s.failed_index != null ? ` (стр. ${s.failed_index + 1})` : "";
      throw new Error((s.error || "Ошибка") + extra);
    }
    if (s.state === "cancelled") throw new Error("Отменено");
    if (s.state === "done")     { setRangeProgress(totalPages, totalPages, "Собираю PDF…"); return; }
    if (s.state === "building") { setRangeProgress(totalPages, totalPages, "Сборка PDF…"); }
    else { setRangeProgress(s.done, totalPages, `Скачано ${s.done} из ${totalPages} стр…`); }
    await delay(280);
  }
}

btnRangePdf.addEventListener("click", async () => {
  if (!lastManga) return;
  const allOpts   = Array.from(chapterSelect.options);
  const fromIdx   = allOpts.findIndex((o) => o.value === rangeFrom.value);
  const toIdx     = allOpts.findIndex((o) => o.value === rangeTo.value);
  if (fromIdx < 0 || toIdx < fromIdx) { setStatus(rangeStatus, "Неверный диапазон", true); return; }

  const selected = allOpts.slice(fromIdx, toIdx + 1).filter((o) => !o.disabled);
  if (!selected.length) { setStatus(rangeStatus, "Нет доступных глав в диапазоне", true); return; }

  const parseOpt = (o) => { try { return JSON.parse(o.value); } catch { return null; } };
  const firstCh  = parseOpt(selected[0]);
  const lastCh   = parseOpt(selected[selected.length - 1]);
  const n1 = firstCh?.number ?? "?";
  const n2 = lastCh?.number  ?? "?";
  const pdfTitle = n1 === n2
    ? `${lastManga.title} — глава ${n1}`
    : `${lastManga.title} — главы ${n1}–${n2}`;

  btnRangePdf.disabled     = true;
  btnCancelRangePdf.hidden = false;
  rangeProgressWrap.hidden = false;
  rangeCancelled           = false;
  activeRangeJobId         = null;
  setRangeProgress(0, selected.length, `Загружаю страницы (0 из ${selected.length} глав)…`);

  try {
    const allUrls = [];
    for (let i = 0; i < selected.length; i++) {
      if (rangeCancelled) throw new Error("Отменено");
      const ch = parseOpt(selected[i]);
      if (!ch) continue;
      setRangeProgress(i, selected.length, `Глава ${i + 1} из ${selected.length} (гл. ${ch.number})…`);
      const res = await fetch("/api/pages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chapter: ch }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.hint || data.error || `Ошибка ${res.status}`);
      allUrls.push(...(data.urls || []));
    }
    if (!allUrls.length) throw new Error("Нет изображений в диапазоне");
    if (rangeCancelled) throw new Error("Отменено");

    setRangeProgress(selected.length, selected.length, `Запускаю сборку (${allUrls.length} стр.)…`);

    const startRes = await fetch("/api/pdf/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls: allUrls, title: pdfTitle }),
    });
    const startData = await startRes.json();
    if (!startRes.ok) throw new Error(startData.hint || startData.error || `Ошибка ${startRes.status}`);

    const { job_id: jobId, total: totalPages } = startData;
    activeRangeJobId = jobId;
    setRangeProgress(0, totalPages, `Скачано 0 из ${totalPages} стр…`);

    await waitRangeJob(jobId, totalPages);

    const pdfRes = await fetch(`/api/pdf/result/${encodeURIComponent(jobId)}`);
    if (!pdfRes.ok) {
      const err = await pdfRes.json().catch(() => ({}));
      throw new Error(err.hint || err.error || `Ошибка PDF ${pdfRes.status}`);
    }
    const blob = await pdfRes.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${safeDownloadBasename(pdfTitle)}.pdf`;
    a.click();
    URL.revokeObjectURL(a.href);
    setRangeProgress(totalPages, totalPages, "Готово.");
  } catch (e) {
    setStatus(rangeStatus, String(e.message || e), true);
  } finally {
    activeRangeJobId         = null;
    btnCancelRangePdf.hidden = true;
    updateRangeButton();
  }
});
