const $ = (id) => document.getElementById(id);

const mangaUrl = $("manga-url");
const btnLoad = $("btn-load");
const mangaStatus = $("manga-status");
const chaptersSection = $("chapters-section");
const chapterSelect = $("chapter-select");
const chapterUrlOverride = $("chapter-url-override");
const btnPdf = $("btn-pdf");
const pdfStatus = $("pdf-status");

let lastManga = null;

async function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  btnPdf.disabled = !pdfCanRun();
}

chapterUrlOverride.addEventListener("input", updatePdfButton);
chapterSelect.addEventListener("change", updatePdfButton);

btnLoad.addEventListener("click", async () => {
  const url = mangaUrl.value.trim();
  if (!url) {
    setStatus(mangaStatus, "Введите URL", true);
    return;
  }
  btnLoad.disabled = true;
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
    setStatus(mangaStatus, String(e.message || e), true);
    chaptersSection.hidden = true;
    updatePdfButton();
  } finally {
    btnLoad.disabled = false;
  }
});

btnPdf.addEventListener("click", async () => {
  const override = chapterUrlOverride.value.trim();
  const path = chapterSelect.value;
  if (!override && (!path || !lastManga)) return;

  btnPdf.disabled = true;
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

    const titleBase = lastManga
      ? `${lastManga.slug_url || "manga"}_${chapterSelect.selectedOptions[0]?.textContent || "chapter"}`
      : "mangalib_chapter";

    const startRes = await fetch("/api/pdf/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls, title: titleBase }),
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
    a.download = pdfRes.headers.get("Content-Disposition")?.match(/filename="?([^";]+)"?/)?.[1] || "chapter.pdf";
    a.click();
    URL.revokeObjectURL(a.href);
    setStatus(pdfStatus, "Готово.");
  } catch (e) {
    setStatus(pdfStatus, String(e.message || e), true);
  } finally {
    updatePdfButton();
  }
});

updatePdfButton();
