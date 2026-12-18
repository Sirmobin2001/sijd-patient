/* SIJD Patient — standalone patient-facing logic (Phase 2).
 * Handles patient fields, questionnaire state, draft persistence and the
 * server-confirmed final submission state. Keeps only response selection,
 * completeness checks and server reply handling.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.SIJDPatientCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const STORAGE_KEY = "sijd_patient_v1";
  const SCHEMA_VERSION = 1;
  const QUESTION_ORDER = ["dsijq", "odi", "pcs", "pseq", "sf36", "tsk"];
  const VIEWS = ["home", "questionnaire", "review", "success"];
  const GENDERS = ["مرد", "زن", "نامشخص"];
  const DEFAULT_GENDER = "مرد";
  const DURATION_UNITS = { day: "روز", week: "هفته", month: "ماه", year: "سال" };
  const ASSESSMENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const REFERENCE_PATTERN = /^SIJD-[0-9A-F]{8}$/;

  const faDigits = (input) => String(input).replace(/[0-9]/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
  const pctOf = (part, whole) => (whole ? Math.round((part / whole) * 100) : 0);

  /* Persian/Arabic digits to plain English digits. UI shows Persian, storage stays English. */
  const toLatinDigits = (input) => String(input == null ? "" : input)
    .replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d)));

  /* ---------- Jalali (Solar Hijri) calendar math ---------- */
  const JALALI_MONTHS = ["فروردین", "اردیبهشت", "خرداد", "تیر", "مرداد", "شهریور", "مهر", "آبان", "آذر", "دی", "بهمن", "اسفند"];
  const JALALI_DOW = ["ش", "ی", "د", "س", "چ", "پ", "ج"];
  const jdiv = (a, b) => Math.trunc(a / b);
  const jmod = (a, b) => a - Math.trunc(a / b) * b;
  const pad2 = (n) => String(n).padStart(2, "0");

  function jalCal(jy) {
    const breaks = [-61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635, 2060, 2097, 2192, 2262, 2324, 2394, 2456, 3178];
    const bl = breaks.length;
    const gy = jy + 621;
    let leapJ = -14;
    let jp = breaks[0];
    let jm = 0;
    let jump = 0;
    let n;
    let i;

    if (jy < jp || jy >= breaks[bl - 1]) return { leap: 0, gy, march: 20 };

    for (i = 1; i < bl; i += 1) {
      jm = breaks[i];
      jump = jm - jp;
      if (jy < jm) break;
      leapJ = leapJ + jdiv(jump, 33) * 8 + jdiv(jmod(jump, 33), 4);
      jp = jm;
    }
    n = jy - jp;
    leapJ = leapJ + jdiv(n, 33) * 8 + jdiv(jmod(n, 33) + 3, 4);
    if (jmod(jump, 33) === 4 && jump - n === 4) leapJ += 1;
    const leapG = jdiv(gy, 4) - jdiv((jdiv(gy, 100) + 1) * 3, 4) - 150;
    const march = 20 + leapJ - leapG;
    if (jump - n < 6) n = n - jump + jdiv(jump + 4, 33) * 33;
    let leap = jmod(jmod(n + 1, 33) - 1, 4);
    if (leap === -1) leap = 4;
    return { leap, gy, march };
  }

  function g2d(gy, gm, gd) {
    let d = jdiv((gy + jdiv(gm - 8, 6) + 100100) * 1461, 4) + jdiv(153 * jmod(gm + 9, 12) + 2, 5) + gd - 34840408;
    d = d - jdiv(jdiv(gy + 100100 + jdiv(gm - 8, 6), 100) * 3, 4) + 752;
    return d;
  }

  function d2g(jdn) {
    let j = 4 * jdn + 139361631;
    j = j + jdiv(jdiv(4 * jdn + 183187720, 146097) * 3, 4) * 4 - 3908;
    const i = jdiv(jmod(j, 1461), 4) * 5 + 308;
    const gd = jdiv(jmod(i, 153), 5) + 1;
    const gm = jmod(jdiv(i, 153), 12) + 1;
    const gy = jdiv(j, 1461) - 100100 + jdiv(8 - gm, 6);
    return { gy, gm, gd };
  }

  function j2d(jy, jm, jd) {
    const r = jalCal(jy);
    return g2d(r.gy, 3, r.march) + (jm - 1) * 31 - jdiv(jm, 7) * (jm - 7) + jd - 1;
  }

  function d2j(jdn) {
    const gy = d2g(jdn).gy;
    let jy = gy - 621;
    const r = jalCal(jy);
    const jdn1f = g2d(gy, 3, r.march);
    let jd;
    let jm;
    let k = jdn - jdn1f;

    if (k >= 0) {
      if (k <= 185) {
        jm = 1 + jdiv(k, 31);
        jd = jmod(k, 31) + 1;
        return { jy, jm, jd };
      }
      k -= 186;
    } else {
      jy -= 1;
      k += 179;
      if (r.leap === 1) k += 1;
    }
    jm = 7 + jdiv(k, 30);
    jd = jmod(k, 30) + 1;
    return { jy, jm, jd };
  }

  function jMonthLength(jy, jm) {
    if (jm <= 6) return 31;
    if (jm <= 11) return 30;
    return jalCal(jy).leap === 0 ? 30 : 29;
  }

  function jalaliToGregorian(jy, jm, jd) {
    return d2g(j2d(jy, jm, jd));
  }

  function todayJalali(now) {
    const d = now instanceof Date ? now : new Date();
    return d2j(g2d(d.getFullYear(), d.getMonth() + 1, d.getDate()));
  }

  function todayJalaliStr(now) {
    const t = todayJalali(now);
    return `${t.jy}/${pad2(t.jm)}/${pad2(t.jd)}`;
  }

  function parseJalaliDate(value) {
    const m = toLatinDigits(value).trim().match(/^(\d{3,4})\/(\d{1,2})\/(\d{1,2})$/);
    if (!m) return null;
    const jy = Number(m[1]);
    const jm = Number(m[2]);
    const jd = Number(m[3]);
    if (jy < 1200 || jy > 1700 || jm < 1 || jm > 12 || jd < 1 || jd > jMonthLength(jy, jm)) return null;
    return { jy, jm, jd };
  }

  function jalaliFromGregorian(gy, gm, gd) {
    return d2j(g2d(gy, gm, gd));
  }

  /* ---------- Patient field helpers ---------- */
  function normalizeMobile(value) {
    let v = toLatinDigits(value).replace(/[^\d+]/g, "");
    if (v.includes("+")) v = (v.startsWith("+") ? "+" : "") + v.replace(/\+/g, "");
    return v.slice(0, 14);
  }

  function normalizeWholeNumber(value, maxLength) {
    const match = toLatinDigits(value).match(/\d+/);
    return match ? match[0].slice(0, maxLength) : "";
  }

  function normalizeDecimalNumber(value, keepTrailingDot) {
    let v = toLatinDigits(value).replace(/٫/g, ".").replace(/[^0-9.]/g, "");
    const parts = v.split(".");
    const whole = (parts[0] || "").slice(0, 3);
    if (parts.length === 1) return whole;
    const fraction = parts.slice(1).join("").slice(0, 1);
    if (!fraction && !keepTrailingDot) return whole;
    return whole + "." + fraction;
  }

  function normalizeVas(value) {
    const s = toLatinDigits(value).trim();
    if (s === "") return "";
    const n = Number(s);
    return Number.isInteger(n) && n >= 0 && n <= 10 ? String(n) : "";
  }

  function normalizeDurationUnit(value) {
    const aliases = {
      day: "day", "روز": "day",
      week: "week", "هفته": "week",
      month: "month", "ماه": "month",
      year: "year", "سال": "year"
    };
    return aliases[String(value == null ? "" : value).trim().toLowerCase()] || "month";
  }

  function normalizeAgeTyping(value) {
    let latin = toLatinDigits(value).replace(/[^0-9]/g, "").slice(0, 3);
    if (latin.length > 1) latin = latin.replace(/^0+/, "") || "0";
    return latin;
  }

  function clampAge(value) {
    const latin = toLatinDigits(value).replace(/[^0-9]/g, "").slice(0, 3);
    if (latin === "") return "";
    let n = parseInt(latin, 10);
    if (Number.isNaN(n)) return "";
    n = Math.min(120, Math.max(1, n));
    return String(n);
  }

  function sanitizePatient(patient, now) {
    const p = patient && typeof patient === "object" ? patient : {};
    const gender = GENDERS.includes(p.gender) ? p.gender : DEFAULT_GENDER;
    let date = toLatinDigits(p.date).trim();
    if (!parseJalaliDate(date)) date = todayJalaliStr(now);
    return {
      name: String(p.name == null ? "" : p.name),
      age: toLatinDigits(p.age).replace(/[^0-9]/g, "").slice(0, 3),
      gender,
      date,
      mobile: normalizeMobile(p.mobile),
      height: normalizeWholeNumber(p.height, 3),
      weight: normalizeDecimalNumber(p.weight),
      painDuration: normalizeWholeNumber(p.painDuration, 4),
      painDurationUnit: normalizeDurationUnit(p.painDurationUnit),
      vas: normalizeVas(p.vas)
    };
  }

  /* ---------- State ---------- */
  function defaultState(now) {
    return {
      schemaVersion: SCHEMA_VERSION,
      status: "draft",
      patient: {
        name: "",
        age: "",
        gender: DEFAULT_GENDER,
        date: todayJalaliStr(now),
        mobile: "",
        height: "",
        weight: "",
        painDuration: "",
        painDurationUnit: "month",
        vas: ""
      },
      responses: { dsijq: {}, odi: {}, pcs: {}, pseq: {}, sf36: {}, tsk: {} },
      view: "home",
      activeQId: "dsijq",
      assessmentId: null,
      submission: null
    };
  }

  /* Submission is valid only when it carries server-confirmed fields. */
  function sanitizeSubmission(value) {
    if (!value || typeof value !== "object") return null;
    const reference = typeof value.reference === "string" ? value.reference.trim() : "";
    const assessmentId = typeof value.assessmentId === "string" ? value.assessmentId.trim().toLowerCase() : "";
    const submittedAt = typeof value.submittedAt === "string" ? value.submittedAt.trim() : "";
    const submittedJalali = typeof value.submittedJalali === "string" ? value.submittedJalali.trim() : "";
    const submittedTime = typeof value.submittedTime === "string" ? value.submittedTime.trim() : "";
    if (value.serverConfirmed !== true) return null;
    if (!REFERENCE_PATTERN.test(reference) || !ASSESSMENT_ID_PATTERN.test(assessmentId)) return null;
    if (!submittedAt || !Number.isFinite(Date.parse(submittedAt))) return null;
    if (!/^\d{4}\/\d{2}\/\d{2}$/.test(submittedJalali) || !parseJalaliDate(submittedJalali)) return null;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(submittedTime)) return null;
    return {
      reference,
      assessmentId,
      submittedAt,
      submittedJalali,
      submittedTime,
      serverConfirmed: true
    };
  }

  function sanitizeStateObject(saved, now) {
    const base = defaultState(now);
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return base;

    const state = base;
    state.patient = sanitizePatient(saved.patient, now);

    const sourceResponses = saved.responses && typeof saved.responses === "object" && !Array.isArray(saved.responses)
      ? saved.responses
      : {};
    for (const qId of QUESTION_ORDER) {
      const src = sourceResponses[qId];
      const clean = {};
      if (src && typeof src === "object" && !Array.isArray(src)) {
        for (const [key, raw] of Object.entries(src)) {
          if (typeof raw === "number" && Number.isInteger(raw)) clean[key] = raw;
          else if (typeof raw === "string" && raw.trim() !== "") {
            const n = Number(raw);
            if (Number.isInteger(n)) clean[key] = n;
          }
        }
      }
      state.responses[qId] = clean;
    }

    const submission = sanitizeSubmission(saved.submission);
    if (saved.status === "submitted" && submission) {
      state.status = "submitted";
      state.submission = submission;
      state.assessmentId = submission.assessmentId;
      state.view = "success";
    } else {
      state.status = "draft";
      state.view = VIEWS.includes(saved.view) && saved.view !== "success" ? saved.view : "home";
      state.activeQId = QUESTION_ORDER.includes(saved.activeQId) ? saved.activeQId : "dsijq";
      if (state.view === "questionnaire" && !QUESTION_ORDER.includes(saved.activeQId)) state.view = "home";
      state.assessmentId = typeof saved.assessmentId === "string" && ASSESSMENT_ID_PATTERN.test(saved.assessmentId)
        ? saved.assessmentId.toLowerCase()
        : null;
    }
    return state;
  }

  function loadState(raw, now) {
    if (raw == null || raw === "") return defaultState(now);
    try {
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      return sanitizeStateObject(parsed, now);
    } catch (error) {
      return defaultState(now);
    }
  }

  function saveState(storage, state) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(state));
      return true;
    } catch (error) {
      return false;
    }
  }

  function loadStoredState(storage, now) {
    let raw = null;
    try {
      raw = storage.getItem(STORAGE_KEY);
    } catch (error) {
      raw = null;
    }
    return loadState(raw, now);
  }

  function clearStoredState(storage) {
    try {
      storage.removeItem(STORAGE_KEY);
      return true;
    } catch (error) {
      return false;
    }
  }

  /* ---------- Questionnaire content helpers ---------- */
  function getQuestion(content, qId) {
    if (!content || !content.questionnaires) return null;
    return content.questionnaires[qId] || null;
  }

  function getEntries(content, qId) {
    const q = getQuestion(content, qId);
    if (!q) return [];
    return q.sections || q.items || [];
  }

  function getEntry(content, qId, entryId) {
    const id = Number(entryId);
    if (!Number.isFinite(id)) return null;
    return getEntries(content, qId).find((entry) => entry.id === id) || null;
  }

  function getOptionsForEntry(content, qId, entry) {
    const q = getQuestion(content, qId);
    if (!q || !entry) return [];
    if (q.sections) return entry.options || [];
    if (q.kind === "sf36") return (q.response_sets && q.response_sets[entry.response_set]) || [];
    return q.scale || [];
  }

  function getTotal(content, qId) {
    return getEntries(content, qId).length;
  }

  function normalizeOptionValue(content, qId, entryId, rawValue) {
    if (rawValue === null || rawValue === undefined || typeof rawValue === "boolean") return null;
    if (typeof rawValue === "string" && rawValue.trim() === "") return null;
    const entry = getEntry(content, qId, entryId);
    if (!entry) return null;
    const n = Number(rawValue);
    if (!Number.isInteger(n)) return null;
    const allowed = getOptionsForEntry(content, qId, entry).some((option) => option.value === n);
    return allowed ? n : null;
  }

  function getAnsweredCount(content, qId, responses) {
    const resp = responses && responses[qId];
    if (!resp || typeof resp !== "object") return 0;
    return getEntries(content, qId).reduce((count, entry) => {
      return count + (normalizeOptionValue(content, qId, entry.id, resp[entry.id]) !== null ? 1 : 0);
    }, 0);
  }

  function getQuestionProgress(content, qId, responses) {
    const total = getTotal(content, qId);
    const answered = getAnsweredCount(content, qId, responses);
    return {
      qId,
      total,
      answered,
      remaining: total - answered,
      percent: pctOf(answered, total),
      complete: total > 0 && answered === total
    };
  }

  function getCompletion(content, responses) {
    const order = content && content.order ? content.order : QUESTION_ORDER;
    return order.map((qId) => {
      const question = getQuestion(content, qId);
      const meta = (content.meta && content.meta[qId]) || {};
      const progress = getQuestionProgress(content, qId, responses);
      return {
        ...progress,
        code: meta.code || qId.toUpperCase(),
        name_fa: question ? question.name_fa : qId,
        name_en: question ? question.name_en : ""
      };
    });
  }

  function getOverallProgress(content, responses) {
    const items = getCompletion(content, responses);
    const total = items.reduce((sum, item) => sum + item.total, 0);
    const answered = items.reduce((sum, item) => sum + item.answered, 0);
    return {
      total,
      answered,
      remaining: total - answered,
      percent: pctOf(answered, total),
      complete: total > 0 && answered === total,
      items
    };
  }

  function getMissing(content, responses) {
    return getCompletion(content, responses).filter((item) => !item.complete);
  }

  function canSubmit(state, content) {
    if (!state || state.status === "submitted") {
      return { ok: false, reason: "submitted", missing: [] };
    }
    const missing = getMissing(content, state.responses);
    if (missing.length > 0) return { ok: false, reason: "incomplete", missing };
    return { ok: true, reason: "", missing: [] };
  }

  function recordAnswer(state, content, qId, entryId, rawValue) {
    if (!state || state.status === "submitted") return false;
    if (!QUESTION_ORDER.includes(qId)) return false;
    const entry = getEntry(content, qId, entryId);
    if (!entry) return false;
    const value = normalizeOptionValue(content, qId, entry.id, rawValue);
    if (value === null) return false;
    if (!state.responses[qId] || typeof state.responses[qId] !== "object") state.responses[qId] = {};
    if (state.responses[qId][entry.id] !== value) state.assessmentId = null;
    state.responses[qId][entry.id] = value;
    return true;
  }

  function clearQuestionnaireResponses(state, content, qId) {
    if (!state || state.status === "submitted") return false;
    if (!QUESTION_ORDER.includes(qId) || !getQuestion(content, qId)) return false;
    state.responses[qId] = {};
    state.assessmentId = null;
    return true;
  }

  /* ---------- Submission (server-confirmed) ---------- */
  function randomHex(length, randomFn) {
    let out = "";
    while (out.length < length) {
      const r = typeof randomFn === "function" ? randomFn() : Math.random();
      const bounded = Math.min(Math.max(Number.isFinite(Number(r)) ? Number(r) : 0, 0), 0.9999999999);
      out += Math.floor(bounded * 0xffffffff).toString(16).padStart(8, "0");
    }
    return out.slice(0, length).toUpperCase();
  }

  function isValidAssessmentId(value) {
    return typeof value === "string" && ASSESSMENT_ID_PATTERN.test(value);
  }

  function buildAssessmentId(randomFn) {
    const hex = randomHex(32, randomFn).toLowerCase();
    const variant = "89ab"[parseInt(hex.charAt(16), 16) & 3];
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-4" + hex.slice(13, 16) + "-" + variant + hex.slice(17, 20) + "-" + hex.slice(20, 32);
  }

  function ensureAssessmentId(state, randomFn) {
    if (!state || typeof state !== "object") return null;
    if (isValidAssessmentId(state.assessmentId)) return state.assessmentId.toLowerCase();
    state.assessmentId = buildAssessmentId(randomFn);
    return state.assessmentId;
  }

  /* Parses the server-provided Tehran timestamp "YYYY-MM-DD HH:mm:ss" into Jalali date and time labels. */
  function parseServerTimestamp(value) {
    if (typeof value !== "string") return null;
    const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
    if (!m) return null;
    const gy = Number(m[1]);
    const gm = Number(m[2]);
    const gd = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    if (gm < 1 || gm > 12 || gd < 1 || gd > 31 || hour > 23 || minute > 59 || second > 59) return null;
    const probe = new Date(Date.UTC(gy, gm - 1, gd));
    if (probe.getUTCFullYear() !== gy || probe.getUTCMonth() !== gm - 1 || probe.getUTCDate() !== gd) return null;
    const j = jalaliFromGregorian(gy, gm, gd);
    if (j.jy < 1200 || j.jy > 1700) return null;
    return {
      jalali: `${j.jy}/${pad2(j.jm)}/${pad2(j.jd)}`,
      time: `${pad2(hour)}:${pad2(minute)}`
    };
  }

  /*
   * Applies a successful server reply. Only a well-formed confirmation for the
   * current assessment id locks the form; otherwise state is left untouched.
   */
  function applyServerSubmission(state, content, serverReply) {
    if (!state || state.status === "submitted") return false;
    if (!serverReply || typeof serverReply !== "object" || Array.isArray(serverReply)) return false;
    const check = canSubmit(state, content);
    if (!check.ok) return false;
    const reference = typeof serverReply.trackingCode === "string" ? serverReply.trackingCode.trim() : "";
    const assessmentId = typeof serverReply.assessmentId === "string" ? serverReply.assessmentId.trim().toLowerCase() : "";
    const receivedAt = typeof serverReply.receivedAt === "string" ? serverReply.receivedAt.trim() : "";
    const receivedAtTehran = typeof serverReply.receivedAtTehran === "string" ? serverReply.receivedAtTehran.trim() : "";
    if (!REFERENCE_PATTERN.test(reference)) return false;
    if (!isValidAssessmentId(assessmentId)) return false;
    if (!isValidAssessmentId(state.assessmentId) || assessmentId !== state.assessmentId.toLowerCase()) return false;
    if (!receivedAt || !Number.isFinite(Date.parse(receivedAt))) return false;
    const stamp = parseServerTimestamp(receivedAtTehran);
    if (!stamp) return false;

    state.submission = {
      reference,
      assessmentId,
      submittedAt: receivedAt,
      submittedJalali: stamp.jalali,
      submittedTime: stamp.time,
      serverConfirmed: true
    };
    state.assessmentId = assessmentId;
    state.status = "submitted";
    state.view = "success";
    return true;
  }

  function newAssessment(now) {
    return defaultState(now);
  }

  return Object.freeze({
    STORAGE_KEY,
    SCHEMA_VERSION,
    QUESTION_ORDER,
    VIEWS,
    GENDERS,
    DURATION_UNITS,
    JALALI_MONTHS,
    JALALI_DOW,
    faDigits,
    toLatinDigits,
    pctOf,
    pad2,
    jalCal,
    jalaliToGregorian,
    jalaliFromGregorian,
    todayJalali,
    todayJalaliStr,
    parseJalaliDate,
    jMonthLength,
    parseServerTimestamp,
    normalizeMobile,
    normalizeWholeNumber,
    normalizeDecimalNumber,
    normalizeVas,
    normalizeDurationUnit,
    normalizeAgeTyping,
    clampAge,
    sanitizePatient,
    defaultState,
    sanitizeStateObject,
    loadState,
    saveState,
    loadStoredState,
    clearStoredState,
    getQuestion,
    getEntries,
    getEntry,
    getOptionsForEntry,
    getTotal,
    normalizeOptionValue,
    getAnsweredCount,
    getQuestionProgress,
    getCompletion,
    getOverallProgress,
    getMissing,
    canSubmit,
    recordAnswer,
    clearQuestionnaireResponses,
    isValidAssessmentId,
    buildAssessmentId,
    ensureAssessmentId,
    applyServerSubmission,
    newAssessment
  });
});
