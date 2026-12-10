// fce-forms — Flagler Coastal Enterprises LLC form backend.
//
// POST /quote receives the website's "Request a quote" form, stores every
// submission in KV (the client registry), and emails it to the company
// inbox via MailChannels. The KV write happens FIRST: if the email send
// fails, the submission is still stored and the record says so.
//
// POST /submit receives the public-site forms from On The Record,
// PublicDocket and the /links page (Phase 2, Dec. 4, 2026). One JSON
// endpoint, a "type" field per form:
//   sponsor       — partner/sponsor inquiries (OTR Partner page, PD
//                   sponsor panel); carries a "site" field.
//   request-area  — OTR "Request Your Area" (Coverage page).
//   follow        — OTR follow-by-email (building, topic, key date).
//   error-report  — "Report an error" on OTR cards/panels and in
//                   PublicDocket's Corrections panel; site + page fields.
//   newsletter    — /links email capture for later Substack batch import
//                   (collects only; it does NOT subscribe anyone).
// Submissions are stored in the same KV namespace under keys
// "<type>:<ISO timestamp>:<random suffix>" — the same shape as quote
// keys, so the registry readers (cf-kv.py) handle them unchanged.
// POSTs are accepted only from the three properties' origins; every
// form carries the same "company_website" honeypot as /quote. No email
// is sent for /submit types — the fce-forms-checker cron surfaces new
// submissions to Jetmir, exactly like the quote checker does for quotes.
//
// Field names match quote.html on the company website exactly:
//   name, business_name, email, phone, business_type, city, employees,
//   years_operating, help (checkboxes, repeatable), details, start_when,
//   reply_method, company_website (honeypot — real visitors never fill it)

const NOTIFY_EMAIL = "coastalenterprises386@gmail.com";
const FROM_EMAIL = "forms@coastalenterprises386.workers.dev";
const FROM_NAME = "FCE Website Forms";
const MAX_BODY_BYTES = 32768; // 32 KB

const HELP_LABELS = {
  "operations-consulting": "Operations consulting",
  "cost-research-budget": "Project cost research & budget management",
  "business-systems": "Business systems & administrative setup",
  "development-advisory": "Development advisory & project coordination",
  "not-sure": "Not sure yet",
};

const EMPLOYEE_LABELS = {
  "1-5": "1–5",
  "6-15": "6–15",
  "16-30": "16–30",
  "31-50": "31–50",
  "50+": "50+",
};

const YEARS_LABELS = {
  "not-open-yet": "Not open yet",
  "under-1": "Under 1 year",
  "1-3": "1–3 years",
  "3-10": "3–10 years",
  "10+": "10+ years",
};

const START_LABELS = {
  "asap": "As soon as possible",
  "within-a-month": "Within a month",
  "within-3-months": "Within 3 months",
  "researching": "Just researching",
};

const REPLY_LABELS = {
  email: "Email",
  phone: "Phone call",
  text: "Text message",
};

const REPLY_PHRASE = {
  email: "by email",
  phone: "by phone",
  text: "by text message",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/" && request.method === "GET") {
      return htmlResponse(
        pageShell(
          "FCE Forms",
          "<h1>Flagler Coastal Enterprises — Forms</h1>" +
            "<p>This endpoint receives submissions from the company website. " +
            "There is nothing to see here; if you meant to request a quote, please use the form on the website.</p>"
        ),
        200
      );
    }

    if (url.pathname === "/submit") {
      return handleSubmit(request, env);
    }

    if (url.pathname !== "/quote") {
      return new Response("Not found", { status: 404 });
    }
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    return handleQuote(request, env);
  },
};

async function handleQuote(request, env) {
  const contentType = request.headers.get("content-type") || "";
  const wantsJson =
    contentType.includes("application/json") ||
    (request.headers.get("accept") || "").includes("application/json");

  // Reject oversized bodies before parsing anything.
  const declared = parseInt(request.headers.get("content-length") || "0", 10);
  if (declared && declared > MAX_BODY_BYTES) {
    return errorResponse(wantsJson, ["That submission was too large to send. Please trim the “Tell us what's going on” box and try again."], 413);
  }

  let fields;
  try {
    fields = await parseBody(request, contentType);
  } catch (err) {
    return errorResponse(wantsJson, ["We couldn't read that submission. Please try again, or email us directly at " + NOTIFY_EMAIL + "."], 400);
  }

  // Honeypot: a real visitor never sees or fills "company_website".
  // If it has a value, silently pretend success and drop the submission.
  if ((fields.company_website || "").trim() !== "") {
    return successResponse(wantsJson, fields);
  }

  // Validation — name, business name, and a plausible email are required.
  const problems = [];
  if (!fields.name) problems.push("your name");
  if (!fields.business_name) problems.push("your business name");
  if (!fields.email) {
    problems.push("your email address");
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(fields.email)) {
    problems.push("an email address that looks complete (it seems to be missing a part)");
  }
  if (problems.length) {
    return errorResponse(
      wantsJson,
      ["We still need " + joinList(problems) + " before we can take your request. Please go back, fill those in, and send it again — or email us at " + NOTIFY_EMAIL + "."],
      422
    );
  }

  const receivedAt = new Date().toISOString();
  const record = {
    type: "quote",
    received_at: receivedAt,
    name: fields.name,
    business_name: fields.business_name,
    email: fields.email,
    phone: fields.phone || "",
    business_type: fields.business_type || "",
    city: fields.city || "",
    employees: fields.employees || "",
    years_operating: fields.years_operating || "",
    help: fields.help || [],
    details: fields.details || "",
    start_when: fields.start_when || "",
    reply_method: fields.reply_method || "",
    user_agent: request.headers.get("user-agent") || "",
    email_status: "pending",
  };

  // 1) Store first — the registry keeps the submission no matter what.
  const key =
    "quote:" + receivedAt + ":" + Math.random().toString(36).slice(2, 10);
  try {
    await env.QUOTES.put(key, JSON.stringify(record));
  } catch (err) {
    return errorResponse(wantsJson, ["Something went wrong on our side and your request was not saved. Please email us directly at " + NOTIFY_EMAIL + " and we will take it from there."], 500);
  }

  // 2) Then email the company inbox. Failure is recorded, never fatal.
  try {
    const status = await sendEmail(record);
    record.email_status = "sent (MailChannels HTTP " + status + ")";
  } catch (err) {
    record.email_status = "failed: " + String(err && err.message ? err.message : err);
  }
  try {
    await env.QUOTES.put(key, JSON.stringify(record));
  } catch (err) {
    // The submission is already stored; only the email-status note failed.
    console.log("fce-forms: could not update email_status for " + key);
  }
  console.log("fce-forms: stored " + key + " — email " + record.email_status);

  return successResponse(wantsJson, fields);
}

// ---------- /submit: the public-site forms ----------

const ALLOWED_ORIGINS = [
  "https://on-the-record.coastalenterprises386.workers.dev",
  "https://publicdocket.coastalenterprises386.workers.dev",
  "https://flagler-coastal-website.coastalenterprises386.workers.dev",
];
const SUBMIT_TYPES = ["sponsor", "request-area", "follow", "error-report", "newsletter", "suggestion-box"];
const SUBMIT_SITES = ["on-the-record", "publicdocket", "links"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

async function handleSubmit(request, env) {
  const origin = request.headers.get("origin") || "";
  const originOk = ALLOWED_ORIGINS.includes(origin);

  if (request.method === "OPTIONS") {
    if (!originOk) return submitJson({ ok: false, errors: ["Origin not allowed."] }, 403, "");
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "POST, OPTIONS",
        "access-control-allow-headers": "content-type, accept",
        "access-control-max-age": "86400",
        vary: "Origin",
      },
    });
  }
  if (request.method !== "POST") {
    return submitJson({ ok: false, errors: ["Method not allowed."] }, 405, originOk ? origin : "");
  }
  if (!originOk) {
    return submitJson({ ok: false, errors: ["Origin not allowed."] }, 403, "");
  }

  const declared = parseInt(request.headers.get("content-length") || "0", 10);
  if (declared && declared > MAX_BODY_BYTES) {
    return submitJson({ ok: false, errors: ["That submission was too large to send. Please shorten it and try again."] }, 413, origin);
  }

  let raw;
  try {
    raw = await parseRawBody(request);
  } catch (err) {
    return submitJson({ ok: false, errors: ["We couldn't read that submission. Please try again."] }, 400, origin);
  }

  // Honeypot — same field name as /quote. Pretend success, store nothing.
  if ((raw.company_website || "").trim() !== "") {
    return submitJson({ ok: true }, 200, origin);
  }

  const type = (raw.type || "").trim();
  if (!SUBMIT_TYPES.includes(type)) {
    return submitJson({ ok: false, errors: ["Unknown form type."] }, 400, origin);
  }

  const clean = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const f = {
    site: clean(raw.site, 40),
    name: clean(raw.name, 200),
    business: clean(raw.business, 200),
    email: clean(raw.email, 254),
    interest: clean(raw.interest, 200),
    area: clean(raw.area, 200),
    subject: clean(raw.subject, 300),
    context: clean(raw.context, 100),
    door: clean(raw.door, 40),
    page: clean(raw.page, 1000),
    message: clean(raw.message, 5000),
  };

  const problems = [];
  const needEmail = (required) => {
    if (!f.email) {
      if (required) problems.push("your email address");
    } else if (!EMAIL_RE.test(f.email)) {
      problems.push("an email address that looks complete (it seems to be missing a part)");
    }
  };
  if (type === "sponsor") {
    if (!SUBMIT_SITES.includes(f.site)) problems.push("which site the inquiry came from");
    if (!f.name) problems.push("your name");
    needEmail(true);
  } else if (type === "request-area") {
    f.site = "on-the-record";
    if (!f.name) problems.push("your name");
    if (!f.area) problems.push("the area you are requesting");
    needEmail(true);
  } else if (type === "follow") {
    f.site = "on-the-record";
    if (!f.subject) problems.push("what you want to follow");
    needEmail(true);
  } else if (type === "error-report") {
    if (!SUBMIT_SITES.includes(f.site)) problems.push("which site the report came from");
    if (!f.message) problems.push("a short note about what looks wrong");
    needEmail(false);
  } else if (type === "suggestion-box") {
    if (!SUBMIT_SITES.includes(f.site)) problems.push("which site the note came from");
    if (!["tip", "suggestion"].includes(f.door)) problems.push("which door the note came through (tip or suggestion)");
    if (!f.message) problems.push("your note");
    needEmail(false);
  } else if (type === "newsletter") {
    f.site = "links";
    needEmail(true);
  }
  if (problems.length) {
    return submitJson(
      { ok: false, errors: ["We still need " + joinList(problems) + " before we can take that. Please fill those in and send it again."] },
      422,
      origin
    );
  }

  const receivedAt = new Date().toISOString();
  const record = {
    type,
    received_at: receivedAt,
    site: f.site,
    name: f.name,
    business: f.business,
    email: f.email,
    interest: f.interest,
    area: f.area,
    subject: f.subject,
    context: f.context,
    page: f.page,
    message: f.message,
    user_agent: request.headers.get("user-agent") || "",
  };
  const key = type + ":" + receivedAt + ":" + Math.random().toString(36).slice(2, 10);
  try {
    await env.QUOTES.put(key, JSON.stringify(record));
  } catch (err) {
    return submitJson(
      { ok: false, errors: ["Something went wrong on our side and that was not saved. Please try again in a few minutes."] },
      500,
      origin
    );
  }
  console.log("fce-forms: stored " + key + " (" + f.site + ")");
  return submitJson({ ok: true }, 200, origin);
}

async function parseRawBody(request) {
  const contentType = request.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
      throw new Error("body too large");
    }
    const data = JSON.parse(text || "{}");
    const out = {};
    for (const [k, v] of Object.entries(data || {})) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  const form = await request.formData();
  let total = 0;
  const out = {};
  for (const [k, v] of form.entries()) {
    if (typeof v === "string") {
      total += v.length;
      if (!(k in out)) out[k] = v;
    }
  }
  if (total > MAX_BODY_BYTES) throw new Error("body too large");
  return out;
}

function submitJson(obj, status, origin) {
  const headers = { "content-type": "application/json; charset=utf-8", vary: "Origin" };
  if (origin) headers["access-control-allow-origin"] = origin;
  return new Response(JSON.stringify(obj), { status, headers });
}

async function parseBody(request, contentType) {
  if (contentType.includes("application/json")) {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
      throw new Error("body too large");
    }
    const data = JSON.parse(text || "{}");
    return normalize(data, (obj, k) => obj[k]);
  }

  // Form posts (urlencoded or multipart) — FormData handles both.
  const form = await request.formData();
  // FormData has no byte count; re-check the total size of what arrived.
  let total = 0;
  for (const [, v] of form.entries()) {
    if (typeof v === "string") total += v.length;
  }
  if (total > MAX_BODY_BYTES) throw new Error("body too large");
  return normalize(form, (obj, k) =>
    k === "help" ? obj.getAll(k) : obj.get(k)
  );
}

function normalize(source, get) {
  const one = (k) => {
    const v = get(source, k);
    return typeof v === "string" ? v.trim() : "";
  };
  let help = get(source, "help");
  if (typeof help === "string") help = help ? [help] : [];
  if (!Array.isArray(help)) help = [];
  help = help.filter((v) => typeof v === "string").map((v) => v.trim()).filter(Boolean);

  return {
    name: one("name"),
    business_name: one("business_name"),
    email: one("email"),
    phone: one("phone"),
    business_type: one("business_type"),
    city: one("city"),
    employees: one("employees"),
    years_operating: one("years_operating"),
    help,
    details: one("details"),
    start_when: one("start_when"),
    reply_method: one("reply_method"),
    company_website: one("company_website"),
  };
}

async function sendEmail(record) {
  const helpText = record.help.length
    ? record.help.map((h) => "- " + (HELP_LABELS[h] || h)).join("\n")
    : "(none selected)";

  const lines = [
    "New quote request from the Flagler Coastal Enterprises website.",
    "",
    "Name:           " + record.name,
    "Business:       " + record.business_name,
    "Email:          " + record.email,
    "Phone:          " + (record.phone || "(not given)"),
    "",
    "Business type:  " + (record.business_type || "(not given)"),
    "Location:       " + (record.city || "(not given)"),
    "Employees:      " + (EMPLOYEE_LABELS[record.employees] || record.employees || "(not given)"),
    "Operating:      " + (YEARS_LABELS[record.years_operating] || record.years_operating || "(not given)"),
    "",
    "Needs help with:",
    helpText,
    "",
    "In their own words:",
    record.details || "(nothing written)",
    "",
    "Looking to start: " + (START_LABELS[record.start_when] || record.start_when || "(not given)"),
    "Reply by:         " + (REPLY_LABELS[record.reply_method] || "(no preference given)"),
    "",
    "Received: " + record.received_at,
    "Stored in the quote registry (KV) — this email is a copy.",
  ];

  const res = await fetch("https://api.mailchannels.net/tx/v1/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: NOTIFY_EMAIL }] }],
      from: { email: FROM_EMAIL, name: FROM_NAME },
      reply_to: { email: record.email, name: record.name },
      subject: "New quote request — " + record.business_name,
      content: [{ type: "text/plain", value: lines.join("\n") }],
    }),
  });
  if (!res.ok) {
    throw new Error("MailChannels HTTP " + res.status);
  }
  return res.status;
}

// ---------- Responses ----------

function successResponse(wantsJson, fields) {
  if (wantsJson) {
    return jsonResponse({ ok: true }, 200);
  }
  const phrase = REPLY_PHRASE[fields.reply_method] || "using the contact details you gave us";
  return htmlResponse(
    pageShell(
      "Thank you — Flagler Coastal Enterprises LLC",
      "<p class=\"kicker\">Request a quote</p>" +
        "<h1>Thank you — your request is in.</h1>" +
        "<div class=\"rule\"></div>" +
        "<p>We have your quote request" +
        (fields.business_name ? " for <strong>" + escapeHtml(fields.business_name) + "</strong>" : "") +
        ". We reply " + phrase + ".</p>" +
        "<p>Prefer to write directly? Email us at <a href=\"mailto:" + NOTIFY_EMAIL + "\">" + NOTIFY_EMAIL + "</a>.</p>" +
        "<p><a href=\"https://flagler-coastal-website.coastalenterprises386.workers.dev/\">Back to the Flagler Coastal Enterprises home page</a></p>"
    ),
    200
  );
}

function errorResponse(wantsJson, messages, status) {
  if (wantsJson) {
    return jsonResponse({ ok: false, errors: messages }, status);
  }
  const items = messages.map((m) => "<p>" + escapeHtml(m) + "</p>").join("");
  return htmlResponse(
    pageShell(
      "Something needs attention — Flagler Coastal Enterprises LLC",
      "<p class=\"kicker\">Request a quote</p>" +
        "<h1>That didn't go through yet.</h1>" +
        "<div class=\"rule\"></div>" +
        items +
        "<p>Nothing you typed was saved. You can use your browser's back button to return to the form with your answers still in place.</p>"
    ),
    status
  );
}

function jsonResponse(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function htmlResponse(body, status) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function pageShell(title, inner) {
  return (
    "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n" +
    "<title>" + escapeHtml(title) + "</title>\n" +
    "<link rel=\"preconnect\" href=\"https://fonts.googleapis.com\">\n" +
    "<link href=\"https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Source+Serif+4:ital,wght@0,400;0,600;1,400&display=swap\" rel=\"stylesheet\">\n" +
    "<style>" +
    "body{margin:0;background:#0A2342;color:#fff;font-family:Inter,system-ui,sans-serif;}" +
    "main{max-width:680px;margin:0 auto;padding:72px 24px;}" +
    "h1{font-family:'Source Serif 4',Georgia,serif;font-weight:600;font-size:2.2rem;line-height:1.15;margin:0 0 16px;}" +
    "p{line-height:1.6;color:#D8DEE8;}" +
    "a{color:#B28D57;}" +
    ".kicker{text-transform:uppercase;letter-spacing:.18em;font-size:.75rem;font-weight:600;color:#B28D57;margin:0 0 20px;}" +
    ".rule{width:56px;height:2px;background:#B28D57;margin:0 0 24px;}" +
    "strong{color:#fff;}" +
    "</style>\n</head>\n<body>\n<main>\n" + inner + "\n</main>\n</body>\n</html>"
  );
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function joinList(items) {
  if (items.length <= 1) return items.join("");
  return items.slice(0, -1).join(", ") + " and " + items[items.length - 1];
}
