const $ = (id) => document.getElementById(id);

const THEME_KEY = "mangalib-theme";

const mangaUrl = $("manga-url");
const btnLoad = $("btn-load");
const btnCancelLoad = $("btn-cancel-load");
const mangaStatus = $("manga-status");
const chaptersSection = $("chapters-section");
const chapterSelect = $("chapter-select");
const chapterUrlOverride = $("chapter-url-override");
const btnPdf = $("btn-pdf");
const btnCancelPdf = $("btn-cancel-pdf");
const pdfStatus = $("pdf-status");
const btnTheme = $("btn-theme");
const iconThemeDark = $("icon-theme-dark");
const iconThemeLight = $("icon-theme-light");

let lastManga = null;
/** @type {AbortController | null} */
let mangaLoadController = null;
/** @type {string | null} */
let activePdfJobId = null;

async function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Имя файла для сохранения: не полагаемся на Content-Disposition (часто ломается с кириллицей). */
function safeDownloadBasename(stem) {
  let s = String(stem || "")
    .trim()
    .replace(/[/\\?%*:|"<>]/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  return s || "manga";
}

/** Имя PDF: русское название манги, том/глава и при наличии — название главы (как на сайте). */
function chapterPdfTitle(mangaTitle, volume, number, chapterName) {
  const t = (mangaTitle || "Манга").trim() || "Манга";
  const v = String(volume ?? "").trim();
  const n = String(number ?? "").trim() || "?";
  const cn = String(chapterName ?? "").trim();
  const tail = cn ? ` — ${cn}` : "";
  if (v && v !== "0") return `${t} — том ${v}, глава ${n}${tail}`;
  return `${t} — глава ${n}${tail}`;
}

/** Опрос фоновой задачи PDF, обновляет статус «скачано X из Y». */
async function waitPdfJob(jobId) {
  const pollMs = 280;
  for (;;) {
    const r = await fetch(
      `/api/pdf/status/${encodeURIComponent(jobId)}`
    );
    const s = await r.json();
    if (r.status === 404) {
      throw new Error("Задача PDF не найдена (возможно, сервер перезапускали).");
    }
    if (s.state === "error") {
      const extra =
        s.failed_index != null
          ? ` (страница ${s.failed_index + 1}${s.total ? ` из ${s.total}` : ""})`
          : "";
      throw new Error((s.error || "Ошибка сборки PDF") + extra);
    }
    if (s.state === "cancelled") {
      throw new Error(s.error || "Отменено");
    }
    if (s.state === "done") {
      setStatus(
        pdfStatus,
        `Страницы скачаны: ${s.total} из ${s.total}. Получаю PDF…`
      );
      return;
    }
    if (s.state === "building") {
      setStatus(
        pdfStatus,
        `Скачано ${s.total} из ${s.total} страниц. Сборка PDF…`
      );
    } else {
      setStatus(
        pdfStatus,
        `Скачано ${s.done} из ${s.total} страниц…`
      );
    }
    await delay(pollMs);
  }
}

function setStatus(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle("error", Boolean(isError));
}

function pdfCanRun() {
  const override = chapterUrlOverride.value.trim();
  if (override) return true;
  const sel = chapterSelect.selectedOptions[0];
  if (sel?.disabled) return false;
  return Boolean(lastManga && chapterSelect.value);
}

function updatePdfButton() {
  btnPdf.disabled = !pdfCanRun() || Boolean(activePdfJobId);
}

chapterUrlOverride.addEventListener("input", updatePdfButton);
chapterSelect.addEventListener("change", updatePdfButton);

function applyTheme(theme) {
  const t = theme === "light" ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  document.documentElement.style.colorScheme = t === "light" ? "light" : "dark";
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute("content", t === "light" ? "light dark" : "dark light");
  if (btnTheme) {
    btnTheme.setAttribute("aria-pressed", t === "dark" ? "true" : "false");
    const sr = btnTheme.querySelector(".sr-only");
    if (sr) sr.textContent = t === "dark" ? "Тёмная тема" : "Светлая тема";
  }
  /* В тёмной теме — иконка солнца («светлее»); в светлой — луна («темнее»). */
  if (iconThemeDark && iconThemeLight) {
    iconThemeDark.hidden = t !== "light";
    iconThemeLight.hidden = t !== "dark";
  }
}

function initTheme() {
  const saved = localStorage.getItem(THEME_KEY);
  applyTheme(saved === "light" ? "light" : "dark");
}

btnTheme?.addEventListener("click", () => {
  const next =
    document.documentElement.dataset.theme === "light" ? "dark" : "light";
  localStorage.setItem(THEME_KEY, next);
  applyTheme(next);
});

initTheme();

btnCancelLoad.addEventListener("click", () => {
  mangaLoadController?.abort();
});

btnCancelPdf.addEventListener("click", async () => {
  if (!activePdfJobId) return;
  try {
    await fetch(
      `/api/pdf/cancel/${encodeURIComponent(activePdfJobId)}`,
      { method: "POST" }
    );
  } catch {
    /* сеть: воркер всё равно может завершиться сам */
  }
});

btnLoad.addEventListener("click", async () => {
  const url = mangaUrl.value.trim();
  if (!url) {
    setStatus(mangaStatus, "Введите URL", true);
    return;
  }
  mangaLoadController?.abort();
  mangaLoadController = new AbortController();
  btnLoad.disabled = true;
  btnCancelLoad.hidden = false;
  setStatus(mangaStatus, "Загрузка списка глав…");
  chaptersSection.hidden = true;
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
      setStatus(
        mangaStatus,
        data.hint || data.error || `Ошибка ${res.status}`,
        true
      );
      chaptersSection.hidden = true;
      updatePdfButton();
      return;
    }
    lastManga = data;
    setStatus(mangaStatus, `«${data.title}» — глав: ${data.chapters.length}`);

    chapterSelect.innerHTML = "";
    let firstOpenValue = null;
    for (const ch of data.chapters) {
      const opt = document.createElement("option");
      const valueObj = {
        slug_url: ch.slug_url,
        volume: ch.volume,
        number: ch.number,
        branch_id: ch.branch_id,
        chapter_name: ch.chapter_name || "",
      };
      opt.value = JSON.stringify(valueObj);
      const baseLabel = `Том ${ch.volume}, гл. ${ch.number}`;
      const label = ch.name ? `${baseLabel} — ${ch.name}` : baseLabel;
      opt.textContent = label;
      opt.disabled = Boolean(ch.restricted);
      chapterSelect.appendChild(opt);
      if (!ch.restricted && firstOpenValue === null) firstOpenValue = opt.value;
    }
    if (firstOpenValue) chapterSelect.value = firstOpenValue;
    chaptersSection.hidden = data.chapters.length === 0;
    updatePdfButton();
  } catch (e) {
    if (e?.name === "AbortError") {
      setStatus(mangaStatus, "Загрузка отменена.");
      chaptersSection.hidden = true;
      updatePdfButton();
      return;
    }
    setStatus(mangaStatus, String(e.message || e), true);
    chaptersSection.hidden = true;
    updatePdfButton();
  } finally {
    btnLoad.disabled = false;
    btnCancelLoad.hidden = true;
    mangaLoadController = null;
  }
});

btnPdf.addEventListener("click", async () => {
  const override = chapterUrlOverride.value.trim();
  const path = chapterSelect.value;
  if (!override && (!path || !lastManga)) return;

  btnPdf.disabled = true;
  activePdfJobId = null;
  btnCancelPdf.hidden = false;
  setStatus(pdfStatus, "Запрашиваю список страниц у API…");

  try {
    let chapterPayload;
    try {
      chapterPayload = path ? JSON.parse(path) : null;
    } catch {
      chapterPayload = null;
    }
    const body = override
      ? { manga_url: override }
      : { chapter: chapterPayload };
    const pagesRes = await fetch("/api/pages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const pagesData = await pagesRes.json();
    if (!pagesRes.ok) {
      setStatus(
        pdfStatus,
        pagesData.hint || pagesData.error || `Ошибка ${pagesRes.status}`,
        true
      );
      return;
    }
    const urls = pagesData.urls || [];
    if (!urls.length) {
      setStatus(pdfStatus, "Нет изображений", true);
      return;
    }

    const vol = pagesData.volume ?? chapterPayload?.volume;
    const num = pagesData.number ?? chapterPayload?.number;
    const chapterName =
      (pagesData.chapter_name || "").trim() ||
      (chapterPayload?.chapter_name || "").trim() ||
      "";
    const mangaTitle =
      (override ? pagesData.manga_title : null) ||
      lastManga?.title ||
      "Манга";
    const titleForPdf = chapterPdfTitle(mangaTitle, vol, num, chapterName);

    const startRes = await fetch("/api/pdf/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls, title: titleForPdf }),
    });
    const startData = await startRes.json();
    if (!startRes.ok) {
      setStatus(
        pdfStatus,
        startData.hint || startData.error || `Ошибка ${startRes.status}`,
        true
      );
      return;
    }
    const { job_id: jobId, total: totalPages } = startData;
    activePdfJobId = jobId;
    setStatus(pdfStatus, `Скачано 0 из ${totalPages} страниц…`);

    await waitPdfJob(jobId);

    const pdfRes = await fetch(
      `/api/pdf/result/${encodeURIComponent(jobId)}`
    );
    if (!pdfRes.ok) {
      const err = await pdfRes.json().catch(() => ({}));
      setStatus(
        pdfStatus,
        err.hint || err.error || `Ошибка PDF ${pdfRes.status}`,
        true
      );
      return;
    }

    const blob = await pdfRes.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${safeDownloadBasename(titleForPdf)}.pdf`;
    a.click();
    URL.revokeObjectURL(a.href);
    setStatus(pdfStatus, "Готово.");
  } catch (e) {
    setStatus(pdfStatus, String(e.message || e), true);
  } finally {
    activePdfJobId = null;
    btnCancelPdf.hidden = true;
    updatePdfButton();
  }
});

updatePdfButton();
