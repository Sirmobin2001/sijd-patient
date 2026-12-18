/* SIJD Patient — patient-facing UI controller (Phase 2).
 * Renders six questionnaires exactly as provided by assets/instruments.patient.js,
 * saves a draft in this browser and submits completed answers to the server.
 */
(function () {
  "use strict";

  const Content = globalThis.SIJDPatientContent;
  const Core = globalThis.SIJDPatientCore;
  const Api = globalThis.SIJDPatientApi;
  if (!Content || !Core || !Api) throw new Error("SIJD Patient assets are not loaded.");
  const PatientConfig = globalThis.SIJD_PATIENT_CONFIG || {};
  const apiClient = Api.createClient({
    endpoint: PatientConfig.submitUrl,
    fetchImpl: typeof window.fetch === "function" ? window.fetch.bind(window) : null
  });

  const ORDER = Core.QUESTION_ORDER;
  const { faDigits, normalizeDurationUnit, normalizeMobile, normalizeWholeNumber,
    normalizeDecimalNumber, normalizeAgeTyping, clampAge, DURATION_UNITS, GENDERS } = Core;

  const root = document.getElementById("view-root");
  const main = document.getElementById("main");
  const modal = document.getElementById("modal");
  const modalTitle = document.getElementById("modal-title");
  const modalMessage = document.getElementById("modal-message");
  const modalOk = document.getElementById("modal-ok");
  const modalCancel = document.getElementById("modal-cancel");

  let state = null;
  let lastSavedTime = null;
  let saveFailed = false;
  let draftRestored = false;
  let isSubmitting = false;
  let calendarView = { jy: 0, jm: 0 };
  let modalResolver = null;
  let lastFocusedBeforeModal = null;
  const ui = { calendarOpen: false, homeError: false, reviewError: false, submitError: null };

  const ICON_INFO = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>';
  const ICON_CAL = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatTime(date) {
    return Core.pad2(date.getHours()) + ":" + Core.pad2(date.getMinutes());
  }

  function prefersReducedMotion() {
    try {
      return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    } catch (error) {
      return false;
    }
  }

  function getStorage() {
    try { return window.localStorage; } catch (error) { return null; }
  }

  function randomFraction() {
    try {
      if (window.crypto && typeof window.crypto.getRandomValues === "function") {
        const buffer = new Uint32Array(1);
        window.crypto.getRandomValues(buffer);
        return buffer[0] / 4294967296;
      }
    } catch (error) { /* fall through */ }
    return Math.random();
  }

  /* Any change to patient details or answers starts a fresh idempotency id for the next submission. */
  function markDraftChanged() {
    if (state && state.status !== "submitted") state.assessmentId = null;
    ui.submitError = null;
  }

  /* ---------- Status, toast, modal ---------- */
  function updateDraftStatus() {
    const el = document.getElementById("draft-status");
    if (!el) return;
    if (isSubmitting) {
      el.textContent = "در حال ارسال به سرور...";
      el.className = "save-chip is-saving";
      return;
    }
    if (state.status === "submitted") {
      el.textContent = "ثبت نهایی انجام شد";
      el.className = "save-chip is-locked";
      return;
    }
    if (saveFailed) {
      el.textContent = "ذخیره خودکار در این مرورگر در دسترس نیست";
      el.className = "save-chip is-warn";
      return;
    }
    if (lastSavedTime) {
      el.textContent = "پیش‌نویس ذخیره شد · " + faDigits(lastSavedTime);
      el.className = "save-chip is-saved";
      return;
    }
    if (draftRestored) {
      el.textContent = "پیش‌نویس قبلی بازیابی شد · ذخیره خودکار فعال است";
      el.className = "save-chip is-saved";
      return;
    }
    el.textContent = "پیش‌نویس به‌صورت خودکار در این مرورگر ذخیره می‌شود";
    el.className = "save-chip";
  }

  function persist() {
    if (state.status === "submitted") {
      const storageLocked = getStorage();
      saveFailed = !(storageLocked && Core.saveState(storageLocked, state));
      updateDraftStatus();
      return !saveFailed;
    }
    const storage = getStorage();
    const ok = !!(storage && Core.saveState(storage, state));
    saveFailed = !ok;
    if (ok) {
      lastSavedTime = formatTime(new Date());
      draftRestored = false;
    }
    updateDraftStatus();
    return ok;
  }

  function toast(message, kind) {
    const host = document.getElementById("toasts");
    if (!host) return;
    const box = document.createElement("div");
    box.className = "toast" + (kind ? " " + kind : "");
    box.textContent = message;
    host.appendChild(box);
    requestAnimationFrame(function () { box.classList.add("show"); });
    setTimeout(function () {
      box.classList.remove("show");
      setTimeout(function () { box.remove(); }, 300);
    }, 2600);
  }

  function openConfirm(options) {
    return new Promise(function (resolve) {
      if (!modal) { resolve(false); return; }
      modalResolver = resolve;
      lastFocusedBeforeModal = document.activeElement;
      modalTitle.textContent = options.title || "تأیید عملیات";
      modalMessage.textContent = options.message || "";
      modalOk.textContent = options.confirmLabel || "تأیید";
      modalOk.className = "btn " + (options.tone === "danger" ? "btn-danger" : "btn-primary");
      modalCancel.textContent = options.cancelLabel || "انصراف";
      modal.hidden = false;
      modal.classList.add("open");
      try { modalOk.focus(); } catch (error) { /* ignore */ }
    });
  }

  function closeConfirm(choice) {
    if (!modal || modal.hidden) return;
    modal.classList.remove("open");
    modal.hidden = true;
    const resolve = modalResolver;
    modalResolver = null;
    const previous = lastFocusedBeforeModal;
    lastFocusedBeforeModal = null;
    if (previous && previous.isConnected && typeof previous.focus === "function") {
      try { previous.focus({ preventScroll: true }); } catch (error) { /* ignore */ }
    }
    if (resolve) resolve(Boolean(choice));
  }

  function trapModalFocus(event) {
    if (!modal || modal.hidden) return;
    const list = Array.from(modal.querySelectorAll("button:not([disabled])")).filter(function (el) { return !el.hidden; });
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  /* ---------- Markup: shared pieces ---------- */
  function progressBar(percent, label, max, now) {
    return '<div class="bar" role="progressbar" aria-label="' + esc(label) + '" aria-valuemin="0" aria-valuemax="' + Number(max) + '" aria-valuenow="' + Number(now) + '"><i style="width:' + Number(percent) + '%"></i></div>';
  }

  function patientCardMarkup() {
    const p = state.patient;
    const vasValue = p.vas === "" ? "ثبت نشده" : faDigits(p.vas) + " از ۱۰";
    const vasButtons = [];
    for (let n = 0; n <= 10; n += 1) {
      const on = p.vas !== "" && Number(p.vas) === n;
      vasButtons.push('<button type="button" class="vas-opt' + (on ? " sel" : "") + '" data-vas="' + n + '" aria-pressed="' + (on ? "true" : "false") + '" aria-label="شدت درد ' + faDigits(n) + ' از ۱۰">' + faDigits(n) + "</button>");
    }
    const genderOptions = GENDERS.map(function (g) {
      return '<option value="' + esc(g) + '"' + (p.gender === g ? " selected" : "") + ">" + esc(g) + "</option>";
    }).join("");
    const unitOptions = Object.keys(DURATION_UNITS).map(function (unit) {
      return '<option value="' + unit + '"' + (p.painDurationUnit === unit ? " selected" : "") + ">" + esc(DURATION_UNITS[unit]) + "</option>";
    }).join("");

    return '' +
      '<section class="card" id="patient-card" aria-labelledby="patient-title">' +
        '<div class="card-head">' +
          '<div><h2 id="patient-title"><span class="dot" aria-hidden="true"></span>مشخصات بیمار</h2>' +
          '<p class="small muted">تکمیل این بخش اختیاری است، اما به شناسایی پاسخ‌های شما کمک می‌کند.</p></div>' +
        '</div>' +
        '<div class="form-grid">' +
          '<label class="field field-wide">' +
            '<span>نام یا کد ارزیابی</span>' +
            '<input type="text" id="patient-name" value="' + esc(p.name) + '" placeholder="مثال: P-10022" autocomplete="off">' +
          '</label>' +
          '<label class="field">' +
            '<span>شماره موبایل</span>' +
            '<input type="text" id="patient-mobile" inputmode="tel" maxlength="14" placeholder="مثال: ۰۹۱۲۳۴۵۶۷۸۹" autocomplete="off" value="' + esc(faDigits(p.mobile)) + '">' +
          '</label>' +
          '<label class="field">' +
            '<span>سن (سال)</span>' +
            '<input type="text" id="patient-age" inputmode="numeric" maxlength="3" placeholder="مثال: ۴۵" autocomplete="off" value="' + esc(p.age ? faDigits(p.age) : "") + '">' +
          '</label>' +
          '<label class="field">' +
            '<span>جنسیت</span>' +
            '<select id="patient-gender">' + genderOptions + "</select>" +
          '</label>' +
          '<label class="field">' +
            '<span>قد (سانتی‌متر)</span>' +
            '<input type="text" id="patient-height" inputmode="numeric" maxlength="3" placeholder="مثال: ۱۷۰" autocomplete="off" value="' + esc(p.height ? faDigits(p.height) : "") + '">' +
          '</label>' +
          '<label class="field">' +
            '<span>وزن (کیلوگرم)</span>' +
            '<input type="text" id="patient-weight" inputmode="decimal" maxlength="5" placeholder="مثال: ۷۲٫۵" autocomplete="off" value="' + esc(p.weight ? faDigits(p.weight).replace(".", "٫") : "") + '">' +
          '</label>' +
          '<label class="field duration-field">' +
            '<span>مدت زمان شروع درد</span>' +
            '<div class="pair">' +
              '<input type="text" id="patient-duration" inputmode="numeric" maxlength="4" placeholder="مثال: ۶" autocomplete="off" aria-label="مدت زمان شروع درد" value="' + esc(p.painDuration ? faDigits(p.painDuration) : "") + '">' +
              '<select id="patient-duration-unit" aria-label="واحد مدت درد">' + unitOptions + "</select>" +
            '</div>' +
          '</label>' +
          '<label class="field">' +
            '<span>تاریخ ارزیابی</span>' +
            '<div class="date-wrap">' +
              '<input type="text" id="patient-date" readonly autocomplete="off" aria-haspopup="dialog" aria-expanded="false" value="' + esc(faDigits(p.date)) + '" aria-label="تاریخ ارزیابی">' +
              '<button type="button" id="date-toggle" class="date-btn" aria-label="باز کردن تقویم شمسی" aria-expanded="false">' + ICON_CAL + "</button>" +
              '<div id="date-pop" class="date-pop" role="dialog" aria-label="تقویم شمسی" hidden></div>' +
            '</div>' +
          '</label>' +
          '<div class="field vas-field field-full">' +
            '<div class="vas-head">' +
              '<span class="label">مقیاس دیداری درد (VAS): <b id="vas-value">' + vasValue + "</b></span>" +
              '<button type="button" id="vas-clear" class="vas-clear" data-action="vas-clear"' + (p.vas === "" ? " hidden" : "") + ">پاک کردن</button>" +
            '</div>' +
            '<div id="vas-scale" class="vas-scale" role="group" aria-label="شدت درد از صفر تا ده">' + vasButtons.join("") + "</div>" +
            '<div class="vas-ends"><span>۰ · بدون درد</span><span>۱۰ · شدیدترین درد</span></div>' +
          '</div>' +
        '</div>' +
      '</section>';
  }

  function renderHomeView() {
    const overall = Core.getOverallProgress(Content, state.responses);
    const missing = overall.items.filter(function (item) { return !item.complete; });

    const cards = overall.items.map(function (item) {
      const q = Content.questionnaires[item.qId];
      const meta = Content.meta[item.qId];
      const pillClass = item.complete ? "done" : (item.answered > 0 ? "doing" : "idle");
      const pillText = item.complete ? "تکمیل‌شده" : (item.answered > 0 ? "در حال انجام" : "شروع نشده");
      const buttonClass = item.answered === 0 ? "btn-primary" : "btn-soft";
      const buttonText = item.answered === 0 ? "شروع پاسخ‌دهی" : (item.complete ? "مشاهده و ویرایش" : "ادامه پاسخ‌دهی");
      return '' +
        '<article class="qcard" data-qcard="' + item.qId + '">' +
          '<div class="qcard-top"><span class="code">' + esc(meta.code) + '</span><span class="pill ' + pillClass + '">' + pillText + "</span></div>" +
          "<h3>" + esc(q.name_fa) + "</h3>" +
          '<p class="en">' + esc(q.name_en) + "</p>" +
          '<div class="progress-row">' +
            progressBar(item.percent, "پیشرفت " + meta.code, item.total, item.answered) +
            '<span class="progress-num">' + faDigits(item.answered) + " از " + faDigits(item.total) + " گویه</span>" +
          "</div>" +
          '<button class="btn ' + buttonClass + ' btn-block" type="button" data-action="open-questionnaire" data-q="' + item.qId + '">' + buttonText + "</button>" +
        "</article>";
    }).join("");

    let feedback = "";
    if (missing.length === 0) {
      feedback = '<div class="feedback ok" id="home-ready"><p><b>همه ' + faDigits(overall.total) + ' گویه پاسخ داده شده‌اند.</b> برای بازبینی نهایی و ثبت پاسخ‌ها، دکمه زیر را بزنید.</p></div>';
    } else if (ui.homeError) {
      feedback = '<div class="feedback error" id="home-submit-feedback" role="alert" tabindex="-1">' +
        '<p><b>هنوز همه پرسشنامه‌ها تکمیل نشده‌اند.</b> برای ثبت نهایی، ابتدا موارد زیر را کامل کنید:</p>' +
        '<ul class="missing-list">' +
          missing.map(function (item) {
            return '<li><button type="button" class="link-btn" data-action="open-questionnaire" data-q="' + item.qId + '">' + esc(item.code) + " — " + esc(item.name_fa) + '</button><span class="missing-count">' + faDigits(item.remaining) + " گویه باقی‌مانده</span></li>";
          }).join("") +
        "</ul></div>";
    } else {
      feedback = '<p class="hint">برای ثبت نهایی باید هر ' + faDigits(overall.total) + ' گویه پاسخ داده شود. ' + faDigits(missing.length) + " پرسشنامه هنوز کامل نشده است.</p>";
    }

    return '' +
      '<div class="view view-home" data-view="home">' +
        '<section class="card hero">' +
          '<p class="eyebrow">خوش آمدید</p>' +
          "<h2>پرسشنامه‌های سلامت شما</h2>" +
          '<p class="lead">لطفاً مشخصات خود را وارد کنید و سپس هر شش پرسشنامه را با دقت تکمیل کنید. پاسخ‌ها به‌صورت خودکار در همین مرورگر ذخیره می‌شوند تا بتوانید بعداً ادامه دهید.</p>' +
          '<ul class="hero-points">' +
            "<li>۶ پرسشنامه · " + faDigits(overall.total) + " گویه</li>" +
            "<li>ذخیره خودکار پیش‌نویس در مرورگر</li>" +
            "<li>ثبت نهایی فقط پس از تکمیل همه گویه‌ها</li>" +
          "</ul>" +
        "</section>" +
        patientCardMarkup() +
        '<section class="section-block" aria-labelledby="list-title">' +
          '<div class="section-head">' +
            '<div><h2 id="list-title">پرسشنامه‌ها</h2><p>هر پرسشنامه را می‌توانید جداگانه تکمیل کنید یا همه را به‌ترتیب پاسخ دهید.</p></div>' +
            '<button class="btn btn-primary" type="button" data-action="start-sequential">شروع پاسخ‌دهی به‌ترتیب</button>' +
          "</div>" +
          '<div class="q-grid">' + cards + "</div>" +
        "</section>" +
        '<section class="card submit-card" id="submit-panel" aria-labelledby="submit-title">' +
          '<div class="submit-head">' +
            '<div><h2 id="submit-title">ثبت نهایی پاسخ‌ها</h2><p class="small muted">پس از پاسخ به همه گویه‌ها می‌توانید پاسخ‌ها را به‌صورت نهایی ثبت کنید.</p></div>' +
            '<div class="overall-badge"><b>' + faDigits(overall.answered) + "</b><span>از " + faDigits(overall.total) + " گویه</span></div>" +
          "</div>" +
          progressBar(overall.percent, "پیشرفت کل پرسشنامه‌ها", overall.total, overall.answered) +
          feedback +
          '<div class="submit-actions">' +
            '<button class="btn btn-primary btn-lg" type="button" id="btn-review" data-action="review-submit">ثبت نهایی پاسخ‌ها</button>' +
          "</div>" +
        "</section>" +
      "</div>";
  }

  /* ---------- Markup: questionnaire items ---------- */
  function radioOptionsMarkup(qId, entryId, options, current) {
    return options.map(function (option) {
      const selected = current === option.value;
      return '<label class="opt' + (selected ? " selected" : "") + '" data-value="' + option.value + '">' +
        '<input type="radio" name="q-' + qId + "-" + entryId + '" value="' + option.value + '" data-q="' + qId + '" data-item="' + entryId + '"' + (selected ? " checked" : "") + ">" +
        "<span>" + esc(option.text_fa || option.label_fa) + "</span>" +
        "</label>";
    }).join("");
  }

  function sectionMarkup(qId, section) {
    const current = state.responses[qId] ? state.responses[qId][section.id] : undefined;
    const answered = Core.normalizeOptionValue(Content, qId, section.id, current) !== null;
    const titleId = "item-title-" + qId + "-" + section.id;
    return '' +
      '<article class="item" data-item="' + section.id + '">' +
        '<div class="item-head">' +
          '<h3 id="' + titleId + '">' + esc(section.title_fa) + "</h3>" +
          '<span class="answered-tag"' + (answered ? "" : " hidden") + ">پاسخ داده شده</span>" +
        "</div>" +
        '<div class="opts" role="radiogroup" aria-labelledby="' + titleId + '">' +
          radioOptionsMarkup(qId, section.id, section.options, current) +
        "</div>" +
      "</article>";
  }

  function scaleMarkup(qId, q, item, index) {
    const current = state.responses[qId] ? state.responses[qId][item.id] : undefined;
    const answered = Core.normalizeOptionValue(Content, qId, item.id, current) !== null;
    const titleId = "item-title-" + qId + "-" + item.id;
    const stem = q.item_stem_fa ? '<span class="stem">' + esc(q.item_stem_fa) + "</span>" : "";
    return '' +
      '<article class="item" data-item="' + item.id + '">' +
        '<div class="item-head">' +
          '<h3 id="' + titleId + '"><span class="q-num">' + faDigits(index + 1) + ".</span>" + stem + esc(item.text_fa) + "</h3>" +
          '<span class="answered-tag"' + (answered ? "" : " hidden") + ">پاسخ داده شده</span>" +
        "</div>" +
        '<div class="chips" role="radiogroup" aria-labelledby="' + titleId + '">' +
          radioOptionsMarkup(qId, item.id, q.scale, current) +
        "</div>" +
      "</article>";
  }

  function sf36Markup(q) {
    let out = "";
    let lastGroup = null;
    q.items.forEach(function (item) {
      if (item.group && item.group !== lastGroup) {
        lastGroup = item.group;
        const group = q.groups.find(function (g) { return g.id === item.group; });
        if (group) out += '<div class="group-note">' + ICON_INFO + "<p>" + esc(group.instruction_fa) + "</p></div>";
      }
      const current = state.responses.sf36 ? state.responses.sf36[item.id] : undefined;
      const answered = Core.normalizeOptionValue(Content, "sf36", item.id, current) !== null;
      const options = q.response_sets[item.response_set] || [];
      const titleId = "item-title-sf36-" + item.id;
      out += '' +
        '<article class="item" data-item="' + item.id + '">' +
          '<div class="item-head">' +
            '<h3 id="' + titleId + '">' + esc(item.text_fa) + "</h3>" +
            '<span class="answered-tag"' + (answered ? "" : " hidden") + ">پاسخ داده شده</span>" +
          "</div>" +
          '<div class="chips" role="radiogroup" aria-labelledby="' + titleId + '">' +
            radioOptionsMarkup("sf36", item.id, options, current) +
          "</div>" +
        "</article>";
    });
    return out;
  }

  function renderQuestionnaireView() {
    const qId = state.activeQId;
    const q = Content.questionnaires[qId];
    const meta = Content.meta[qId];
    const total = Core.getTotal(Content, qId);
    const prog = Core.getQuestionProgress(Content, qId, state.responses);
    const index = ORDER.indexOf(qId);
    const isLast = index === ORDER.length - 1;

    let itemsHtml;
    if (qId === "sf36") itemsHtml = sf36Markup(q);
    else if (q.sections) itemsHtml = q.sections.map(function (section) { return sectionMarkup(qId, section); }).join("");
    else itemsHtml = q.items.map(function (item, i) { return scaleMarkup(qId, q, item, i); }).join("");

    const options = ORDER.map(function (id) {
      return '<option value="' + id + '"' + (id === qId ? " selected" : "") + ">" + esc(Content.meta[id].code) + " - " + esc(Content.meta[id].fa) + "</option>";
    }).join("");

    return '' +
      '<div class="view view-questionnaire" data-view="questionnaire" data-q-view="' + qId + '">' +
        '<div class="q-nav-top">' +
          '<button type="button" class="btn btn-ghost btn-sm" data-action="go-home">بازگشت به فهرست پرسشنامه‌ها</button>' +
          '<label class="q-picker"><span>انتخاب پرسشنامه</span><select id="q-select" aria-label="انتخاب پرسشنامه">' + options + "</select></label>" +
        "</div>" +
        '<section class="q-top card">' +
          '<div class="q-top-head">' +
            '<span class="q-badge">' + esc(meta.code) + "</span>" +
            '<p class="q-en">' + esc(q.name_en) + "</p>" +
            '<h2 id="q-title">' + esc(q.name_fa) + "</h2>" +
            '<p class="sub" id="q-subtitle">' + faDigits(total) + " گویه · " + faDigits(prog.answered) + " پاسخ داده شده</p>" +
          "</div>" +
          '<div class="progress-wrap">' +
            '<div class="progress-line"><span id="q-progress-text">' + faDigits(prog.answered) + " از " + faDigits(total) + ' پاسخ داده شده</span><b id="q-progress-pct">' + faDigits(prog.percent) + "٪</b></div>" +
            '<div class="track" role="progressbar" aria-label="پیشرفت این پرسشنامه" aria-valuemin="0" aria-valuemax="' + total + '" aria-valuenow="' + prog.answered + '"><i id="q-progress-bar" style="width:' + prog.percent + '%"></i></div>' +
          "</div>" +
          '<div class="note" id="q-instructions">' + ICON_INFO + '<div id="q-instructions-text">' + esc(q.instructions_fa) + "</div></div>" +
        "</section>" +
        '<div id="q-items" class="q-items" data-q-view="' + qId + '">' + itemsHtml + "</div>" +
        '<div class="q-foot card">' +
          '<div class="q-foot-row q-foot-main">' +
            '<button type="button" class="btn btn-ghost" id="btn-prev" data-action="prev-questionnaire"' + (index === 0 ? " disabled" : "") + ">پرسشنامه قبلی</button>" +
            '<button type="button" class="btn btn-primary" id="btn-next" data-action="next-questionnaire">' + (isLast ? "پایان و بازگشت به بازبینی" : "پرسشنامه بعدی") + "</button>" +
          "</div>" +
          '<div class="q-foot-row q-foot-sub">' +
            '<button type="button" class="btn btn-danger-ghost btn-sm" id="btn-clear-q" data-action="clear-questionnaire">پاک کردن پاسخ‌های این پرسشنامه</button>' +
            (!isLast ? '<button type="button" class="btn btn-ghost btn-sm" data-action="go-review">رفتن به بازبینی نهایی</button>' : "") +
          "</div>" +
        "</div>" +
      "</div>";
  }

  /* ---------- Markup: review & success ---------- */
  function renderReviewView() {
    const p = state.patient;
    const overall = Core.getOverallProgress(Content, state.responses);
    const missing = overall.items.filter(function (item) { return !item.complete; });
    const ready = missing.length === 0;

    const infoCells = [
      ["نام یا کد ارزیابی", p.name || "ثبت نشده"],
      ["سن", p.age ? faDigits(p.age) + " سال" : "—"],
      ["جنسیت", p.gender || "—"],
      ["تاریخ ارزیابی", faDigits(p.date)],
      ["شماره موبایل", p.mobile ? faDigits(p.mobile) : "—"],
      ["قد", p.height ? faDigits(p.height) + " سانتی‌متر" : "—"],
      ["وزن", p.weight ? faDigits(p.weight).replace(".", "٫") + " کیلوگرم" : "—"],
      ["مدت زمان درد", p.painDuration ? faDigits(p.painDuration) + " " + (DURATION_UNITS[p.painDurationUnit] || DURATION_UNITS.month) : "—"],
      ["شدت درد (VAS)", p.vas !== "" ? faDigits(p.vas) + " از ۱۰" : "ثبت نشده"]
    ].map(function (row) {
      return '<div class="info-cell"><span>' + esc(row[0]) + "</span><strong>" + esc(row[1]) + "</strong></div>";
    }).join("");

    const rows = overall.items.map(function (item) {
      return '' +
        '<li class="review-row' + (item.complete ? " done" : " todo") + '">' +
          '<div class="review-row-main">' +
            '<span class="code">' + esc(item.code) + "</span>" +
            "<div><b>" + esc(item.name_fa) + '</b><span class="review-count">' + faDigits(item.answered) + " از " + faDigits(item.total) + " گویه</span></div>" +
          "</div>" +
          '<div class="review-row-side">' +
            '<span class="pill ' + (item.complete ? "done" : "doing") + '">' + (item.complete ? "تکمیل‌شده" : "ناقص") + "</span>" +
            '<button type="button" class="btn btn-ghost btn-sm" data-action="open-questionnaire" data-q="' + item.qId + '">' + (item.complete ? "مشاهده و ویرایش" : "تکمیل پاسخ‌ها") + "</button>" +
          "</div>" +
        "</li>";
    }).join("");

    const missingList = '<ul class="missing-list">' + missing.map(function (item) {
      return '<li><button type="button" class="link-btn" data-action="open-questionnaire" data-q="' + item.qId + '">' + esc(item.code) + " — " + esc(item.name_fa) + '</button><span class="missing-count">' + faDigits(item.remaining) + " گویه باقی‌مانده</span></li>";
    }).join("") + "</ul>";

    const feedback = ready
      ? '<div class="feedback ok" id="review-ready"><p><b>همه ' + faDigits(overall.total) + ' گویه پاسخ داده شده‌اند.</b> اکنون می‌توانید پاسخ‌ها را به‌صورت نهایی ثبت کنید.</p></div>'
      : '<div class="feedback error' + (ui.reviewError ? " attention" : "") + '" id="review-missing" role="alert" tabindex="-1"><p><b>برای ثبت نهایی باید همه گویه‌ها پاسخ داده شوند.</b></p><p>' + faDigits(overall.remaining) + " گویه در " + faDigits(missing.length) + " پرسشنامه بدون پاسخ مانده است. روی نام پرسشنامه بزنید و پاسخ‌ها را کامل کنید.</p>" + missingList + "</div>";

    let submitFeedback = "";
    if (ui.submitError) {
      const keepNote = ui.submitError.includes("حفظ شده است") ? "" : '<p class="submit-keep-note">پاسخ‌های شما در این مرورگر حفظ شده است.</p>';
      submitFeedback = '<div class="feedback error" id="review-submit-error" role="alert" tabindex="-1">' +
        '<p><b>ارسال پاسخ‌ها ناموفق بود.</b></p>' +
        '<p id="review-submit-error-text">' + esc(ui.submitError) + "</p>" + keepNote +
        "</div>";
    }

    return '' +
      '<div class="view view-review" data-view="review">' +
        '<div class="q-nav-top"><button type="button" class="btn btn-ghost btn-sm" data-action="go-home">بازگشت به فهرست پرسشنامه‌ها</button></div>' +
        '<section class="card page-head">' +
          '<p class="eyebrow">مرحله پایانی</p>' +
          "<h2>بازبینی و ثبت نهایی</h2>" +
          '<p class="lead">لطفاً پیش از ثبت نهایی، پاسخ‌های خود را بررسی کنید. پس از ثبت، امکان ویرایش وجود نخواهد داشت.</p>' +
        "</section>" +
        '<section class="card" aria-labelledby="review-info-title">' +
          '<div class="card-head"><h3 id="review-info-title">مشخصات واردشده</h3><button type="button" class="btn btn-ghost btn-sm" data-action="go-home">ویرایش مشخصات</button></div>' +
          '<div class="info-grid">' + infoCells + "</div>" +
        "</section>" +
        '<section class="card" aria-labelledby="review-list-title">' +
          '<div class="card-head"><h3 id="review-list-title">وضعیت پرسشنامه‌ها</h3><span class="overall-inline">' + faDigits(overall.answered) + " از " + faDigits(overall.total) + " گویه</span></div>" +
          progressBar(overall.percent, "پیشرفت کل پرسشنامه‌ها", overall.total, overall.answered) +
          '<ul class="review-list">' + rows + "</ul>" +
        "</section>" +
        feedback +
        submitFeedback +
        '<div class="submit-actions review-actions">' +
          '<button type="button" class="btn btn-ghost" data-action="go-home">بازگشت</button>' +
          '<button type="button" class="btn btn-primary btn-lg" id="btn-submit-final" data-action="submit-final">' + (ui.submitError ? "تلاش مجدد برای ارسال" : "ثبت نهایی پاسخ‌ها") + "</button>" +
        "</div>" +
        '<p class="footnote">پس از ثبت نهایی، پاسخ‌ها به سرور ارسال و قفل می‌شوند و تا شروع پاسخ‌دهی جدید قابل ویرایش نیستند.</p>' +
      "</div>";
  }

  function renderSuccessView() {
    const sub = state.submission || {};
    const totalQuestions = ORDER.length;
    const dateText = faDigits(sub.submittedJalali || "—");
    const timeText = sub.submittedTime ? " · ساعت " + faDigits(sub.submittedTime) : "";
    return '' +
      '<div class="view view-success" data-view="success">' +
        '<section class="card success-card" aria-labelledby="success-title">' +
          '<div class="success-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="m8 12.5 2.7 2.7L16.2 9.5"/></svg></div>' +
          '<p class="eyebrow">ثبت نهایی انجام شد</p>' +
          '<h2 id="success-title">پاسخ‌های شما با موفقیت ثبت شد</h2>' +
          '<p class="lead">از وقتی که برای تکمیل پرسشنامه‌ها گذاشتید صمیمانه سپاسگزاریم.</p>' +
          '<dl class="success-meta">' +
            '<div><dt>کد پیگیری</dt><dd id="success-reference">' + esc(sub.reference || "—") + "</dd></div>" +
            '<div><dt>تاریخ ثبت</dt><dd id="success-date">' + esc(dateText + timeText) + "</dd></div>" +
            '<div><dt>پرسشنامه‌های تکمیل‌شده</dt><dd>' + faDigits(totalQuestions) + " از " + faDigits(totalQuestions) + "</dd></div>" +
          "</dl>" +
          '<p class="success-note">پاسخ‌های شما ثبت نهایی شد و در سرور ذخیره گردید. لطفاً کد پیگیری را تا پایان پژوهش نزد خود نگه دارید.</p>' +
          '<button type="button" class="btn btn-ghost" data-action="start-new">شروع پاسخ‌دهی جدید</button>' +
        "</section>" +
      "</div>";
  }

  function renderSendingView() {
    return '' +
      '<div class="view view-sending" data-view="sending">' +
        '<section class="card sending-card" role="status" aria-live="polite" aria-busy="true">' +
          '<div class="sending-spinner" aria-hidden="true"></div>' +
          '<h2 id="sending-title">در حال ارسال پاسخ‌ها</h2>' +
          '<p class="lead">پاسخ‌های شما در حال ارسال به سرور و ثبت نهایی است. لطفاً تا دریافت پاسخ، صفحه را نبندید و دوباره دکمه ثبت را نزنید.</p>' +
          '<p class="footnote">تا تأیید سرور، پیش‌نویس پاسخ‌ها در این مرورگر حفظ می‌شود.</p>' +
        "</section>" +
      "</div>";
  }

  /* ---------- Main render ---------- */
  function render(options) {
    const opts = options || {};
    const shouldFocus = opts.focus !== false;
    const shouldScroll = opts.scroll !== false;
    ui.calendarOpen = false;

    let html;
    if (isSubmitting) html = renderSendingView();
    else if (state.status === "submitted") html = renderSuccessView();
    else if (state.view === "questionnaire" && ORDER.includes(state.activeQId)) html = renderQuestionnaireView();
    else if (state.view === "review") html = renderReviewView();
    else html = renderHomeView();

    root.innerHTML = html;
    updateDraftStatus();

    if (shouldScroll) {
      try { window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" }); }
      catch (error) { window.scrollTo(0, 0); }
    }
    if (shouldFocus) {
      try { main.focus({ preventScroll: true }); } catch (error) { main.focus(); }
    }
  }

  function go(view, options) {
    const opts = options || {};
    if (isSubmitting) return;
    if (state.status === "submitted") {
      state.view = "success";
      render({ focus: opts.focus, scroll: opts.scroll });
      return;
    }
    if (view === "questionnaire") {
      const qId = opts.qId || state.activeQId;
      if (!ORDER.includes(qId)) return;
      state.activeQId = qId;
    }
    state.view = view;
    ui.homeError = false;
    ui.reviewError = false;
    persist();
    render({ focus: opts.focus, scroll: opts.scroll });
  }

  function nextQuestionnaire() {
    const index = ORDER.indexOf(state.activeQId);
    if (index < ORDER.length - 1) go("questionnaire", { qId: ORDER[index + 1] });
    else go("review");
  }

  function prevQuestionnaire() {
    const index = ORDER.indexOf(state.activeQId);
    if (index > 0) go("questionnaire", { qId: ORDER[index - 1] });
  }

  function updateQuestionnaireProgressUI(qId) {
    const prog = Core.getQuestionProgress(Content, qId, state.responses);
    const subtitle = document.getElementById("q-subtitle");
    if (subtitle) subtitle.textContent = faDigits(prog.total) + " گویه · " + faDigits(prog.answered) + " پاسخ داده شده";
    const text = document.getElementById("q-progress-text");
    if (text) text.textContent = faDigits(prog.answered) + " از " + faDigits(prog.total) + " پاسخ داده شده";
    const pct = document.getElementById("q-progress-pct");
    if (pct) pct.textContent = faDigits(prog.percent) + "٪";
    const bar = document.getElementById("q-progress-bar");
    if (bar) {
      bar.style.width = prog.percent + "%";
      const track = bar.parentElement;
      if (track) track.setAttribute("aria-valuenow", String(prog.answered));
    }
  }

  function handleRadioChange(radio) {
    const qId = radio.dataset.q;
    const itemId = Number(radio.dataset.item);
    if (!Core.recordAnswer(state, Content, qId, itemId, radio.value)) {
      render({ focus: false, scroll: false });
      return;
    }
    markDraftChanged();
    persist();
    const article = radio.closest(".item");
    if (article) {
      const tag = article.querySelector(".answered-tag");
      if (tag) tag.hidden = false;
      article.querySelectorAll(".opt").forEach(function (label) {
        const input = label.querySelector('input[type="radio"]');
        label.classList.toggle("selected", !!(input && input.checked));
      });
    }
    updateQuestionnaireProgressUI(qId);
  }

  function handlePatientInput(el) {
    switch (el.id) {
      case "patient-name":
        state.patient.name = el.value;
        break;
      case "patient-age": {
        const latin = normalizeAgeTyping(el.value);
        state.patient.age = latin;
        const shown = faDigits(latin);
        if (el.value !== shown) el.value = shown;
        break;
      }
      case "patient-mobile": {
        const latin = normalizeMobile(el.value);
        state.patient.mobile = latin;
        const shown = faDigits(latin);
        if (el.value !== shown) el.value = shown;
        break;
      }
      case "patient-height": {
        const latin = normalizeWholeNumber(el.value, 3);
        state.patient.height = latin;
        const shown = faDigits(latin);
        if (el.value !== shown) el.value = shown;
        break;
      }
      case "patient-weight": {
        const latin = normalizeDecimalNumber(el.value, true);
        state.patient.weight = latin;
        const shown = faDigits(latin).replace(".", "٫");
        if (el.value !== shown) el.value = shown;
        break;
      }
      case "patient-duration": {
        const latin = normalizeWholeNumber(el.value, 4);
        state.patient.painDuration = latin;
        const shown = faDigits(latin);
        if (el.value !== shown) el.value = shown;
        break;
      }
      default:
        return;
    }
    markDraftChanged();
    persist();
  }

  /* ---------- VAS ---------- */
  function refreshVasUI() {
    const value = state.patient.vas;
    document.querySelectorAll("#vas-scale [data-vas]").forEach(function (btn) {
      const on = value !== "" && btn.dataset.vas === String(value);
      btn.classList.toggle("sel", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
    const label = document.getElementById("vas-value");
    if (label) label.textContent = value === "" ? "ثبت نشده" : faDigits(value) + " از ۱۰";
    const clear = document.getElementById("vas-clear");
    if (clear) clear.hidden = value === "";
  }

  /* ---------- Jalali date picker ---------- */
  function dateElements() {
    return {
      pop: document.getElementById("date-pop"),
      input: document.getElementById("patient-date"),
      toggle: document.getElementById("date-toggle")
    };
  }

  function syncDateInput() {
    const els = dateElements();
    if (els.input) els.input.value = state.patient.date ? faDigits(state.patient.date) : "";
  }

  function renderCalendar() {
    const els = dateElements();
    if (!els.pop) return;
    calendarView.jy = Math.min(1700, Math.max(1200, calendarView.jy));
    const jy = calendarView.jy;
    const jm = calendarView.jm;
    const selected = Core.parseJalaliDate(state.patient.date);
    const today = Core.todayJalali();
    const daysInMonth = Core.jMonthLength(jy, jm);
    const first = Core.jalaliToGregorian(jy, jm, 1);
    const offset = (new Date(Date.UTC(first.gy, first.gm - 1, first.gd)).getUTCDay() + 1) % 7;

    let cells = "";
    for (let i = 0; i < offset; i += 1) cells += '<span class="cal-day blank" aria-hidden="true"></span>';
    for (let day = 1; day <= daysInMonth; day += 1) {
      const isSelected = selected && selected.jy === jy && selected.jm === jm && selected.jd === day;
      const isToday = today.jy === jy && today.jm === jm && today.jd === day;
      cells += '<button type="button" class="cal-day' + (isSelected ? " sel" : "") + (isToday ? " today" : "") + '" data-day="' + day + '" aria-label="' + faDigits(day) + " " + Core.JALALI_MONTHS[jm - 1] + '">' + faDigits(day) + "</button>";
    }

    els.pop.innerHTML = '' +
      '<div class="cal-head">' +
        '<button type="button" class="cal-nav" data-cal="py" aria-label="سال قبل" title="سال قبل">»</button>' +
        '<button type="button" class="cal-nav" data-cal="pm" aria-label="ماه قبل" title="ماه قبل">›</button>' +
        '<div class="cal-title">' + Core.JALALI_MONTHS[jm - 1] + " " + faDigits(jy) + "</div>" +
        '<button type="button" class="cal-nav" data-cal="nm" aria-label="ماه بعد" title="ماه بعد">‹</button>' +
        '<button type="button" class="cal-nav" data-cal="ny" aria-label="سال بعد" title="سال بعد">«</button>' +
      "</div>" +
      '<div class="cal-grid">' +
        Core.JALALI_DOW.map(function (d) { return '<span class="dow">' + d + "</span>"; }).join("") +
        cells +
      "</div>" +
      '<div class="cal-foot">' +
        '<button type="button" class="linkish" data-cal="today">برو به امروز</button>' +
        '<span class="tiny muted">' + faDigits(jy) + "/" + faDigits(Core.pad2(jm)) + "</span>" +
      "</div>";
  }

  function openCalendar() {
    const selected = Core.parseJalaliDate(state.patient.date) || Core.todayJalali();
    calendarView = { jy: selected.jy, jm: selected.jm };
    renderCalendar();
    const els = dateElements();
    if (els.pop) els.pop.hidden = false;
    if (els.input) els.input.setAttribute("aria-expanded", "true");
    if (els.toggle) els.toggle.setAttribute("aria-expanded", "true");
    ui.calendarOpen = true;
  }

  function closeCalendar() {
    const els = dateElements();
    if (els.pop) els.pop.hidden = true;
    if (els.input) els.input.setAttribute("aria-expanded", "false");
    if (els.toggle) els.toggle.setAttribute("aria-expanded", "false");
    ui.calendarOpen = false;
  }

  function toggleCalendar() {
    if (ui.calendarOpen) closeCalendar();
    else openCalendar();
  }

  function shiftCalendarMonth(step) {
    calendarView.jm += step;
    if (calendarView.jm < 1) { calendarView.jm = 12; calendarView.jy -= 1; }
    if (calendarView.jm > 12) { calendarView.jm = 1; calendarView.jy += 1; }
    renderCalendar();
  }

  function pickCalendarDay(day) {
    state.patient.date = calendarView.jy + "/" + Core.pad2(calendarView.jm) + "/" + Core.pad2(day);
    markDraftChanged();
    persist();
    syncDateInput();
    closeCalendar();
  }

  function handleCalendarAction(kind) {
    if (kind === "pm") shiftCalendarMonth(-1);
    else if (kind === "nm") shiftCalendarMonth(1);
    else if (kind === "py") { calendarView.jy -= 1; renderCalendar(); }
    else if (kind === "ny") { calendarView.jy += 1; renderCalendar(); }
    else if (kind === "today") {
      const today = Core.todayJalali();
      calendarView = { jy: today.jy, jm: today.jm };
      pickCalendarDay(today.jd);
    }
  }

  /* ---------- Actions ---------- */
  function handleReviewFromHome() {
    const check = Core.canSubmit(state, Content);
    if (!check.ok) {
      ui.homeError = true;
      render({ focus: false, scroll: false });
      const feedback = document.getElementById("home-submit-feedback");
      if (feedback) {
        try { feedback.focus({ preventScroll: true }); } catch (error) { feedback.focus(); }
        if (typeof feedback.scrollIntoView === "function") {
          feedback.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });
        }
      }
      return;
    }
    go("review");
  }

  function handleSubmitFinal() {
    if (isSubmitting) return;
    const check = Core.canSubmit(state, Content);
    if (!check.ok) {
      ui.reviewError = true;
      render({ focus: false, scroll: false });
      const box = document.getElementById("review-missing");
      if (box) {
        box.classList.add("attention");
        try { box.focus({ preventScroll: true }); } catch (error) { box.focus(); }
        if (typeof box.scrollIntoView === "function") {
          box.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "center" });
        }
      }
      return;
    }
    openConfirm({
      title: "تأیید ثبت نهایی",
      message: "پس از ثبت نهایی، پاسخ‌های شما به سرور ارسال و قفل می‌شوند و امکان ویرایش وجود ندارد. آیا از ثبت نهایی مطمئن هستید؟",
      confirmLabel: "بله، ثبت نهایی کن",
      cancelLabel: "انصراف",
      tone: "primary"
    }).then(function (confirmed) {
      if (!confirmed) return;
      submitToServer();
    });
  }

  async function submitToServer() {
    if (isSubmitting) return;
    const check = Core.canSubmit(state, Content);
    if (!check.ok) {
      if (state.status !== "submitted") {
        ui.reviewError = true;
        render({ focus: false, scroll: false });
      }
      return;
    }

    ui.submitError = null;
    const assessmentId = Core.ensureAssessmentId(state, randomFraction);
    if (!assessmentId) {
      ui.submitError = Api.MESSAGES.SERVER_ERROR;
      render({ focus: false, scroll: true });
      return;
    }
    // Keep the pending idempotency id with the draft so a retry (even after reload) reuses it.
    persist();

    isSubmitting = true;
    render({ focus: true, scroll: true });

    let reply;
    try {
      reply = await apiClient.submit(state);
    } catch (error) {
      reply = { ok: false, error: { code: "NETWORK_ERROR", message: Api.MESSAGES.NETWORK_ERROR } };
    }
    isSubmitting = false;

    if (reply && reply.ok === true && Core.applyServerSubmission(state, Content, reply.data)) {
      persist();
      render({ focus: true, scroll: true });
      return;
    }

    const errorMessage = reply && reply.ok === false && reply.error && typeof reply.error.message === "string" && reply.error.message
      ? reply.error.message
      : Api.MESSAGES.INVALID_RESPONSE;
    ui.submitError = errorMessage;
    render({ focus: false, scroll: true });
    const box = document.getElementById("review-submit-error");
    if (box) {
      try { box.focus({ preventScroll: true }); } catch (error) { box.focus(); }
    }
  }

  function handleStartNew() {
    openConfirm({
      title: "شروع پاسخ‌دهی جدید",
      message: "با شروع پاسخ‌دهی جدید، اطلاعات و پاسخ‌های ثبت‌شده فعلی از این مرورگر پاک می‌شود و قابل بازگشت نیست. آیا ادامه می‌دهید؟",
      confirmLabel: "بله، شروع مجدد",
      cancelLabel: "انصراف",
      tone: "danger"
    }).then(function (confirmed) {
      if (!confirmed) return;
      const storage = getStorage();
      if (storage) Core.clearStoredState(storage);
      state = Core.newAssessment(new Date());
      lastSavedTime = null;
      saveFailed = false;
      draftRestored = false;
      isSubmitting = false;
      ui.homeError = false;
      ui.reviewError = false;
      ui.submitError = null;
      ui.calendarOpen = false;
      persist();
      render({ focus: true, scroll: true });
      toast("فرم جدید آماده است.", "ok");
    });
  }

  function handleClearQuestionnaire() {
    const qId = state.activeQId;
    const q = Content.questionnaires[qId];
    if (!q) return;
    openConfirm({
      title: "پاک کردن پاسخ‌های این پرسشنامه",
      message: "همه پاسخ‌های «" + q.name_fa + "» حذف شوند؟",
      confirmLabel: "بله، پاک کن",
      cancelLabel: "انصراف",
      tone: "danger"
    }).then(function (confirmed) {
      if (!confirmed) return;
      if (!Core.clearQuestionnaireResponses(state, Content, qId)) return;
      ui.submitError = null;
      persist();
      render({ focus: true, scroll: false });
      toast("پاسخ‌های این پرسشنامه پاک شد.", "ok");
    });
  }

  /* ---------- Event wiring ---------- */
  root.addEventListener("click", function (event) {
    const target = event.target;
    if (!target || typeof target.closest !== "function") return;

    const dayBtn = target.closest("#date-pop [data-day]");
    if (dayBtn) { event.stopPropagation(); pickCalendarDay(Number(dayBtn.dataset.day)); return; }

    const calBtn = target.closest("#date-pop [data-cal]");
    if (calBtn) { event.stopPropagation(); handleCalendarAction(calBtn.dataset.cal); return; }

    if (target.closest("#patient-date") || target.closest("#date-toggle")) {
      toggleCalendar();
      return;
    }

    const vasBtn = target.closest("#vas-scale [data-vas]");
    if (vasBtn) {
      const next = state.patient.vas === vasBtn.dataset.vas ? "" : vasBtn.dataset.vas;
      state.patient.vas = Core.normalizeVas(next);
      markDraftChanged();
      persist();
      refreshVasUI();
      return;
    }

    const actionEl = target.closest("[data-action]");
    if (!actionEl) return;
    const action = actionEl.dataset.action;

    switch (action) {
      case "open-questionnaire":
        go("questionnaire", { qId: actionEl.dataset.q });
        break;
      case "start-sequential":
        go("questionnaire", { qId: ORDER[0] });
        break;
      case "go-home":
        go("home");
        break;
      case "go-review":
        go("review");
        break;
      case "prev-questionnaire":
        prevQuestionnaire();
        break;
      case "next-questionnaire":
        nextQuestionnaire();
        break;
      case "review-submit":
        handleReviewFromHome();
        break;
      case "submit-final":
        handleSubmitFinal();
        break;
      case "clear-questionnaire":
        handleClearQuestionnaire();
        break;
      case "start-new":
        handleStartNew();
        break;
      case "vas-clear":
        state.patient.vas = "";
        markDraftChanged();
        persist();
        refreshVasUI();
        break;
      default:
        break;
    }
  });

  root.addEventListener("input", function (event) {
    const el = event.target;
    if (!el || !el.id) return;
    handlePatientInput(el);
  });

  root.addEventListener("change", function (event) {
    const el = event.target;
    if (!el) return;

    if (el.id === "patient-gender") {
      state.patient.gender = GENDERS.includes(el.value) ? el.value : Core.GENDERS[0];
      markDraftChanged();
      persist();
      return;
    }
    if (el.id === "patient-duration-unit") {
      const unit = normalizeDurationUnit(el.value);
      state.patient.painDurationUnit = unit;
      el.value = unit;
      markDraftChanged();
      persist();
      return;
    }
    if (el.id === "q-select") {
      if (ORDER.includes(el.value)) go("questionnaire", { qId: el.value });
      return;
    }
    const radio = el.closest ? el.closest('input[type="radio"][data-q]') : null;
    if (radio && radio.checked) {
      handleRadioChange(radio);
      return;
    }
    if (typeof el.id === "string" && el.id.indexOf("patient-") === 0 && el.tagName !== "SELECT") {
      handlePatientInput(el);
    }
  });

  root.addEventListener("focusout", function (event) {
    const el = event.target;
    if (!el || !el.id) return;
    if (el.id === "patient-age" && state.patient.age !== "") {
      const clamped = clampAge(state.patient.age);
      state.patient.age = clamped;
      el.value = faDigits(clamped);
      markDraftChanged();
      persist();
    } else if (el.id === "patient-weight" && state.patient.weight.endsWith(".")) {
      state.patient.weight = state.patient.weight.slice(0, -1);
      el.value = faDigits(state.patient.weight);
      markDraftChanged();
      persist();
    }
  });

  document.addEventListener("click", function (event) {
    if (!ui.calendarOpen) return;
    const target = event.target;
    if (target && typeof target.closest === "function" && target.closest(".date-wrap")) return;
    closeCalendar();
  });

  if (modal) {
    modalOk.addEventListener("click", function () { closeConfirm(true); });
    modalCancel.addEventListener("click", function () { closeConfirm(false); });
    modal.addEventListener("click", function (event) {
      if (event.target === modal) closeConfirm(false);
    });
  }

  document.addEventListener("keydown", function (event) {
    if (modal && !modal.hidden) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeConfirm(false);
      } else if (event.key === "Tab") {
        trapModalFocus(event);
      }
      return;
    }
    if (event.key === "Escape" && ui.calendarOpen) closeCalendar();
  });

  /* ---------- Init ---------- */
  function init() {
    const now = new Date();
    const storage = getStorage();
    let raw = null;
    try { raw = storage ? storage.getItem(Core.STORAGE_KEY) : null; } catch (error) { raw = null; }
    state = storage ? Core.loadStoredState(storage, now) : Core.defaultState(now);
    draftRestored = !!(raw && state.status === "draft");
    render({ focus: false, scroll: false });
  }

  init();
})();
