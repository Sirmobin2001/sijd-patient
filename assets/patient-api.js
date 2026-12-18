/* SIJD Patient — Phase 2 API client (final submission only).
 * Builds the server payload and posts it to the configured Web App endpoint.
 * Drafts never leave the browser. Error messages stay plain and patient-facing.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.SIJDPatientApi = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const QUESTION_ORDER = ["dsijq", "odi", "pcs", "pseq", "sf36", "tsk"];
  const DEFAULT_TIMEOUT_MS = 30000;
  const ENDPOINT_PATTERN = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,}\/exec$/;
  const MESSAGES = Object.freeze({
    CONFIG_ERROR: "ارسال به سرور در حال حاضر پیکربندی نشده است. پاسخ‌های شما در این مرورگر حفظ شده است.",
    INVALID_PAYLOAD: "اطلاعات پاسخ‌ها برای ارسال کامل نیست. پاسخ‌های شما در این مرورگر حفظ شده است.",
    NETWORK_ERROR: "ارتباط با سرور برقرار نشد. پاسخ‌های شما در این مرورگر حفظ شده است. لطفاً اتصال اینترنت را بررسی و دوباره تلاش کنید.",
    TIMEOUT: "ارسال پاسخ‌ها بیش از حد طول کشید. پاسخ‌های شما در این مرورگر حفظ شده است. لطفاً دوباره تلاش کنید.",
    SERVER_ERROR: "ثبت اطلاعات در حال حاضر ممکن نیست. پاسخ‌های شما در این مرورگر حفظ شده است. لطفاً چند لحظه بعد دوباره تلاش کنید.",
    INVALID_RESPONSE: "پاسخ نامعتبری از سرور دریافت شد. پاسخ‌های شما در این مرورگر حفظ شده است. لطفاً دوباره تلاش کنید."
  });

  function isValidEndpoint(value) {
    return typeof value === "string" && ENDPOINT_PATTERN.test(value.trim());
  }

  function fail(code, message) {
    return { ok: false, error: { code: code, message: message || MESSAGES.SERVER_ERROR } };
  }

  /* Payload uses the exact stored raw answers; no transformation or computation. */
  function buildPayload(state) {
    const p = state && state.patient ? state.patient : {};
    const responses = state && state.responses ? state.responses : {};
    const patient = {
      name: String(p.name == null ? "" : p.name),
      mobile: String(p.mobile == null ? "" : p.mobile),
      age: String(p.age == null ? "" : p.age),
      gender: String(p.gender == null ? "" : p.gender),
      height: String(p.height == null ? "" : p.height),
      weight: String(p.weight == null ? "" : p.weight),
      painDuration: String(p.painDuration == null ? "" : p.painDuration),
      painDurationUnit: String(p.painDurationUnit == null ? "" : p.painDurationUnit),
      assessmentDate: String(p.date == null ? "" : p.date),
      vas: String(p.vas == null ? "" : p.vas)
    };
    const answers = {};
    for (const qId of QUESTION_ORDER) {
      const source = responses[qId] && typeof responses[qId] === "object" ? responses[qId] : {};
      const clean = {};
      Object.keys(source)
        .map(function (key) { return Number(key); })
        .filter(function (id) { return Number.isInteger(id) && id > 0; })
        .sort(function (a, b) { return a - b; })
        .forEach(function (id) { clean[String(id)] = source[id]; });
      answers[qId] = clean;
    }
    return {
      schemaVersion: 1,
      assessmentId: state && typeof state.assessmentId === "string" ? state.assessmentId.toLowerCase() : "",
      patient: patient,
      answers: answers
    };
  }

  function normalizeSuccess(data) {
    if (!data || data.ok !== true) return null;
    if (typeof data.assessmentId !== "string" || typeof data.trackingCode !== "string") return null;
    if (typeof data.receivedAt !== "string" || typeof data.receivedAtTehran !== "string") return null;
    return {
      ok: true,
      data: {
        assessmentId: data.assessmentId,
        trackingCode: data.trackingCode,
        receivedAt: data.receivedAt,
        receivedAtTehran: data.receivedAtTehran,
        repeated: data.repeated === true
      }
    };
  }

  async function submitAssessment(endpoint, fetchImpl, timeoutMs, state) {
    if (!isValidEndpoint(endpoint) || typeof fetchImpl !== "function") {
      return fail("CONFIG_ERROR", MESSAGES.CONFIG_ERROR);
    }

    let payload;
    try {
      payload = buildPayload(state);
    } catch (error) {
      return fail("INVALID_PAYLOAD", MESSAGES.INVALID_PAYLOAD);
    }
    if (!payload.assessmentId) return fail("INVALID_PAYLOAD", MESSAGES.INVALID_PAYLOAD);

    let controller = null;
    let timer = null;
    let timedOut = false;
    const clearTimer = function () { if (timer !== null) { clearTimeout(timer); timer = null; } };

    try {
      if (typeof AbortController === "function") controller = new AbortController();
      const requestOptions = {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload),
        cache: "no-store",
        credentials: "omit",
        redirect: "follow"
      };
      if (controller) requestOptions.signal = controller.signal;

      const timeoutPromise = new Promise(function (_, reject) {
        timer = setTimeout(function () {
          timedOut = true;
          if (controller) { try { controller.abort(); } catch (error) { /* ignore */ } }
          reject(new Error("request timeout"));
        }, timeoutMs);
      });

      const response = await Promise.race([fetchImpl(endpoint, requestOptions), timeoutPromise]);
      const raw = await Promise.race([response.text(), timeoutPromise]);
      clearTimer();

      let data = null;
      try { data = JSON.parse(raw); } catch (error) { data = null; }

      if (response && response.ok) {
        const success = normalizeSuccess(data);
        if (success) return success;
        if (data && data.ok === false && data.error && typeof data.error.message === "string" && data.error.message.trim() !== "") {
          return fail(typeof data.error.code === "string" && data.error.code ? data.error.code : "SERVER_REJECTED", data.error.message.trim());
        }
        return fail("INVALID_RESPONSE", MESSAGES.INVALID_RESPONSE);
      }

      if (data && data.ok === false && data.error && typeof data.error.message === "string" && data.error.message.trim() !== "") {
        return fail(typeof data.error.code === "string" && data.error.code ? data.error.code : "SERVER_REJECTED", data.error.message.trim());
      }
      return fail("SERVER_ERROR", MESSAGES.SERVER_ERROR);
    } catch (error) {
      clearTimer();
      if (timedOut) return fail("TIMEOUT", MESSAGES.TIMEOUT);
      return fail("NETWORK_ERROR", MESSAGES.NETWORK_ERROR);
    }
  }

  function createClient(options) {
    const opts = options || {};
    const endpoint = typeof opts.endpoint === "string" ? opts.endpoint.trim() : "";
    const fetchImpl = typeof opts.fetchImpl === "function" ? opts.fetchImpl : null;
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
    return Object.freeze({
      endpointConfigured: isValidEndpoint(endpoint),
      buildPayload: buildPayload,
      submit: function (state) { return submitAssessment(endpoint, fetchImpl, timeoutMs, state); }
    });
  }

  return Object.freeze({
    DEFAULT_TIMEOUT_MS,
    MESSAGES,
    isValidEndpoint,
    buildPayload,
    createClient
  });
});
