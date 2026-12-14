// Call bookings: suppliers and partners pick a free time on /book.
// Bookings are kept in a JSON file. On Railway that file lives on the volume
// mounted at /data, so it survives redeploys.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Resend } = require("resend");

// ---- Availability (Eastern Time) -----------------------------------------
const TZ = "America/New_York";
const TZ_LABEL = "Eastern Time";
const WORK_DAYS = [1, 2, 3, 4, 5]; // Monday–Friday
const START_MIN = 12 * 60; // 12:00 PM
const END_MIN = 18 * 60; // 6:00 PM (last call starts 5:30 PM)
const SLOT_MIN = 30;
const DAYS_AHEAD = 21; // how far ahead people can book
const MIN_NOTICE_MIN = 120; // no bookings less than 2 hours ahead
const FIRST_DAY = 1; // earliest day people can book: 1 = tomorrow (no same-day calls)
// Days off, as YYYY-MM-DD. Add more in Railway → Variables → BOOKING_BLOCKED_DATES
// (comma separated), e.g. 2026-12-24,2026-12-31
const BLOCKED_DATES = new Set(
  ["2026-12-25", "2027-01-01"].concat(
    (process.env.BOOKING_BLOCKED_DATES || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  )
);

// ---- Email ---------------------------------------------------------------
const RESEND_KEY = (process.env.RESEND_API_KEY || "").trim();
const resend = RESEND_KEY ? new Resend(RESEND_KEY) : null;
const OWNER_EMAIL = (process.env.BOOKING_NOTIFY_EMAIL || "ali.salameh@auravitaenutritions.com").trim();
const FROM = process.env.BOOKING_FROM || "Ali Salameh <ali.salameh@auravitaenutritions.com>";
const OWNER_NAME = "Ali Salameh";
const OWNER_PHONE = "(704) 615-7872";

// ---- Storage -------------------------------------------------------------
const DATA_DIR =
  process.env.BOOKINGS_DIR ||
  (fs.existsSync("/data") ? "/data" : path.join(__dirname, "..", "data"));
const FILE = path.join(DATA_DIR, "bookings.json");

function load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}
function save(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = FILE + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, FILE);
}
// One change at a time, so two people can't take the same slot.
let queue = Promise.resolve();
function exclusive(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

// ---- Time helpers --------------------------------------------------------
const partsFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TZ, hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
});
function zoned(ms) {
  const p = {};
  for (const { type, value } of partsFmt.formatToParts(new Date(ms))) p[type] = value;
  return {
    y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute, s: +p.second,
    dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday),
  };
}
function offsetMs(ms) {
  const z = zoned(ms);
  return Date.UTC(z.y, z.m - 1, z.d, z.h, z.min, z.s) - Math.floor(ms / 1000) * 1000;
}
// Eastern wall-clock time → UTC milliseconds (handles daylight saving).
function easternToUtc(y, m, d, minutes) {
  const guess = Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60);
  let t = guess - offsetMs(guess);
  t = guess - offsetMs(t);
  return t;
}
const ymd = (z) => `${z.y}-${String(z.m).padStart(2, "0")}-${String(z.d).padStart(2, "0")}`;

function allSlots(now = Date.now()) {
  const out = [];
  const today = zoned(now);
  for (let i = FIRST_DAY; i <= DAYS_AHEAD; i++) {
    // Noon UTC on each calendar day avoids DST edge cases when stepping days.
    const dayZ = zoned(Date.UTC(today.y, today.m - 1, today.d + i, 17));
    if (!WORK_DAYS.includes(dayZ.dow) || BLOCKED_DATES.has(ymd(dayZ))) continue;
    for (let t = START_MIN; t + SLOT_MIN <= END_MIN; t += SLOT_MIN) {
      const start = easternToUtc(dayZ.y, dayZ.m, dayZ.d, t);
      if (start - now >= MIN_NOTICE_MIN * 60000) out.push(start);
    }
  }
  return out;
}

function openSlots() {
  const taken = new Set(load().filter((b) => b.status === "booked").map((b) => b.start));
  return allSlots().filter((s) => !taken.has(new Date(s).toISOString()));
}

function describe(iso) {
  const d = new Date(iso);
  const date = d.toLocaleDateString("en-US", { timeZone: TZ, weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const time = d.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
  const end = new Date(d.getTime() + SLOT_MIN * 60000)
    .toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" });
  return { date, time, end, line: `${date}, ${time} – ${end} ${TZ_LABEL}` };
}

// ---- Validation ----------------------------------------------------------
const clean = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
const EMAIL_RE = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}$/i;

function validate(body) {
  const b = body || {};
  const f = {
    start: clean(b.start, 40),
    name: clean(b.name, 80),
    company: clean(b.company, 120),
    email: clean(b.email, 160).toLowerCase(),
    phone: clean(b.phone, 40),
    country: clean(b.country, 60),
    topic: String(b.topic == null ? "" : b.topic).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim().slice(0, 1000),
  };
  const errors = {};
  if (!f.name) errors.name = "Enter your name.";
  if (!f.company) errors.company = "Enter your company.";
  if (!EMAIL_RE.test(f.email)) errors.email = "Enter a valid email, like name@company.com.";
  if (f.phone.replace(/\D/g, "").length < 7) errors.phone = "Enter a phone number we can call, with country code if outside the US.";
  const t = Date.parse(f.start);
  if (!f.start || Number.isNaN(t)) errors.start = "Pick a time.";
  else f.start = new Date(t).toISOString();
  return { f, errors };
}

// ---- Emails --------------------------------------------------------------
const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icsEsc = (s) => String(s).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const icsTime = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

function ics(b, method) {
  const start = Date.parse(b.start);
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//AuraVitae//Booking//EN", `METHOD:${method}`,
    "BEGIN:VEVENT",
    `UID:${b.id}@auravitaenutritions.com`,
    `SEQUENCE:${method === "CANCEL" ? 1 : 0}`,
    `DTSTAMP:${icsTime(Date.now())}`,
    `DTSTART:${icsTime(start)}`,
    `DTEND:${icsTime(start + SLOT_MIN * 60000)}`,
    `SUMMARY:${icsEsc(`Call: ${OWNER_NAME} (AuraVitae) & ${b.name} (${b.company})`)}`,
    `DESCRIPTION:${icsEsc(`Phone call. ${OWNER_NAME} will call ${b.name} at ${b.phone}${b.country ? " (" + b.country + ")" : ""}.${b.topic ? "\n\nTopic: " + b.topic : ""}`)}`,
    `LOCATION:${icsEsc("Phone: " + b.phone)}`,
    `ORGANIZER;CN=${OWNER_NAME}:mailto:${OWNER_EMAIL}`,
    `STATUS:${method === "CANCEL" ? "CANCELLED" : "CONFIRMED"}`,
    "END:VEVENT", "END:VCALENDAR",
  ];
  return lines.join("\r\n") + "\r\n";
}

function shell(inner) {
  return (
    `<!doctype html><html><body style="margin:0;background:#F6F8F9;font-family:Helvetica,Arial,sans-serif;color:#14202B">` +
    `<div style="max-width:560px;margin:0 auto;padding:32px 20px">` +
    `<div style="background:#FFFFFF;border:1px solid #E3E7EA;border-radius:16px;padding:28px">${inner}</div>` +
    `<p style="text-align:center;font-size:12px;color:#5B6770;margin-top:20px">AuraVitae Nutritions · auravitaenutritions.com</p>` +
    `</div></body></html>`
  );
}
const row = (label, value) =>
  `<tr><td style="padding:8px 16px 8px 0;color:#4A5560;vertical-align:top;white-space:nowrap">${label}</td><td style="padding:8px 0;vertical-align:top">${value}</td></tr>`;

async function send(msg, key) {
  if (!resend) {
    console.log("[booking] RESEND_API_KEY not set; email not sent:", msg.subject);
    return;
  }
  const { error } = await resend.emails.send(msg, { idempotencyKey: key });
  if (error) throw new Error(error.message || JSON.stringify(error));
}

async function bookingEmails(b, origin) {
  const when = describe(b.start);
  const cancelUrl = `${origin}/book?cancel=${encodeURIComponent(b.id + "." + b.token)}`;
  const attachment = [{ filename: "call.ics", content: Buffer.from(ics(b, "REQUEST")).toString("base64"), contentType: "text/calendar; method=REQUEST" }];

  const guest = send({
    from: FROM, to: [b.email], replyTo: OWNER_EMAIL,
    subject: `Call confirmed: ${when.date.replace(/, \d{4}$/, "")} at ${when.time} ET`,
    html: shell(
      `<h1 style="margin:0 0 12px;font-size:22px">Your call with ${OWNER_NAME} is booked</h1>` +
      `<p style="margin:0 0 18px;line-height:1.6;color:#4A5560">Hi ${esc(b.name.split(" ")[0])}, thanks for booking. ${OWNER_NAME} will call you at the number below.</p>` +
      `<table role="presentation" style="border-collapse:collapse;font-size:15px;margin-bottom:18px">` +
      row("When", esc(when.line)) + row("Length", `${SLOT_MIN} minutes`) + row("We’ll call", esc(b.phone)) +
      (b.country ? row("From", esc(b.country)) : "") +
      (b.topic ? row("Topic", esc(b.topic).replace(/\n/g, "<br>")) : "") +
      `</table>` +
      `<p style="margin:0 0 8px;line-height:1.6;color:#4A5560">The attached invite adds the call to your calendar.</p>` +
      `<p style="margin:0;line-height:1.6;color:#4A5560">Can’t make it? <a href="${esc(cancelUrl)}" style="color:#7A5C14">Cancel this call</a> and pick a new time, or reply to this email.</p>` +
      `<p style="margin:20px 0 0;line-height:1.5">${OWNER_NAME}<br><span style="color:#4A5560">AuraVitae Nutritions · ${OWNER_PHONE}</span></p>`
    ),
    text:
      `Your call with ${OWNER_NAME} is booked.\n\nWhen: ${when.line}\nLength: ${SLOT_MIN} minutes\nWe'll call: ${b.phone}\n` +
      (b.topic ? `Topic: ${b.topic}\n` : "") +
      `\nCan't make it? Cancel here: ${cancelUrl}\n\n${OWNER_NAME}\nAuraVitae Nutritions · ${OWNER_PHONE}`,
    attachments: attachment,
  }, `booking-guest-${b.id}`);

  const owner = send({
    from: FROM, to: [OWNER_EMAIL], replyTo: b.email,
    subject: `New call booked: ${b.company} · ${when.date.replace(/, \d{4}$/, "")} ${when.time} ET`,
    html: shell(
      `<h1 style="margin:0 0 16px;font-size:22px">New call booked</h1>` +
      `<table role="presentation" style="border-collapse:collapse;font-size:15px">` +
      row("When", esc(when.line)) + row("Name", esc(b.name)) + row("Company", esc(b.company)) +
      (b.country ? row("Calling from", esc(b.country)) : "") +
      row("Phone", `<a href="tel:${esc(b.phone.replace(/[^\d+]/g, ""))}" style="color:#7A5C14">${esc(b.phone)}</a>`) +
      row("Email", `<a href="mailto:${esc(b.email)}" style="color:#7A5C14">${esc(b.email)}</a>`) +
      (b.topic ? row("Topic", esc(b.topic).replace(/\n/g, "<br>")) : "") +
      `</table>`
    ),
    text: `New call booked\n\nWhen: ${when.line}\nName: ${b.name}\nCompany: ${b.company}\n` + (b.country ? `Calling from: ${b.country}\n` : "") + `Phone: ${b.phone}\nEmail: ${b.email}\n` + (b.topic ? `Topic: ${b.topic}\n` : ""),
    attachments: attachment,
  }, `booking-owner-${b.id}`);

  const results = await Promise.allSettled([guest, owner]);
  results.forEach((r) => r.status === "rejected" && console.error("[booking] email failed:", r.reason.message));
}

async function cancelEmails(b) {
  const when = describe(b.start);
  const attachment = [{ filename: "cancel.ics", content: Buffer.from(ics(b, "CANCEL")).toString("base64"), contentType: "text/calendar; method=CANCEL" }];
  const results = await Promise.allSettled([
    send({
      from: FROM, to: [b.email], replyTo: OWNER_EMAIL,
      subject: `Call cancelled: ${when.date.replace(/, \d{4}$/, "")} at ${when.time} ET`,
      html: shell(`<h1 style="margin:0 0 12px;font-size:22px">Your call is cancelled</h1><p style="margin:0;line-height:1.6;color:#4A5560">Your call on ${esc(when.line)} is cancelled. To book a new time, use the booking link ${OWNER_NAME} sent you, or reply to this email.</p>`),
      text: `Your call on ${when.line} is cancelled. To book a new time, use the booking link ${OWNER_NAME} sent you, or reply to this email.`,
      attachments: attachment,
    }, `booking-guest-cancel-${b.id}`),
    send({
      from: FROM, to: [OWNER_EMAIL], replyTo: b.email,
      subject: `Call cancelled: ${b.company} · ${when.date.replace(/, \d{4}$/, "")} ${when.time} ET`,
      html: shell(`<h1 style="margin:0 0 12px;font-size:22px">Call cancelled</h1><p style="margin:0;line-height:1.6;color:#4A5560">${esc(b.name)} (${esc(b.company)}) cancelled the call on ${esc(when.line)}. The time is open again.</p>`),
      text: `${b.name} (${b.company}) cancelled the call on ${when.line}. The time is open again.`,
      attachments: attachment,
    }, `booking-owner-cancel-${b.id}`),
  ]);
  results.forEach((r) => r.status === "rejected" && console.error("[booking] email failed:", r.reason.message));
}

// ---- Public API ----------------------------------------------------------
function config() {
  return { timeZone: TZ, timeZoneLabel: TZ_LABEL, slotMinutes: SLOT_MIN, ownerName: OWNER_NAME };
}

function slots() {
  return { ...config(), slots: openSlots().map((s) => new Date(s).toISOString()) };
}

function create(body, origin) {
  const { f, errors } = validate(body);
  if (Object.keys(errors).length) return Promise.resolve({ status: 400, body: { error: "Please check the highlighted fields.", fields: errors } });
  return exclusive(() => {
    if (!allSlots().map((s) => new Date(s).toISOString()).includes(f.start)) {
      return { status: 409, body: { error: "That time isn’t available any more. Please pick another." } };
    }
    const list = load();
    if (list.some((b) => b.status === "booked" && b.start === f.start)) {
      return { status: 409, body: { error: "Someone just booked that time. Please pick another." } };
    }
    // One upcoming call per email address keeps the calendar from filling up by mistake.
    const now = new Date().toISOString();
    if (list.some((b) => b.status === "booked" && b.email === f.email && b.start > now)) {
      return { status: 409, body: { error: "You already have a call booked. Check your email to cancel it if you need a different time." } };
    }
    const booking = {
      id: crypto.randomBytes(8).toString("hex"),
      token: crypto.randomBytes(16).toString("hex"),
      status: "booked",
      ...f,
      createdAt: now,
    };
    list.push(booking);
    save(list);
    return { status: 200, body: { ok: true, start: booking.start, when: describe(booking.start).line }, booking };
  }).then((r) => {
    if (r.booking) bookingEmails(r.booking, origin).catch((e) => console.error("[booking]", e.message));
    return r;
  });
}

function findForCancel(code) {
  const [id, token] = String(code || "").split(".");
  if (!id || !token) return null;
  const b = load().find((x) => x.id === id);
  if (!b || b.token.length !== token.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(b.token), Buffer.from(token))) return null;
  return b;
}

function lookup(code) {
  const b = findForCancel(code);
  if (!b) return { status: 404, body: { error: "We couldn’t find that booking. The link may be incomplete." } };
  return { status: 200, body: { status: b.status, when: describe(b.start).line, past: b.start < new Date().toISOString() } };
}

function cancel(code) {
  return exclusive(() => {
    const b = findForCancel(code);
    if (!b) return { status: 404, body: { error: "We couldn’t find that booking. The link may be incomplete." } };
    if (b.status !== "booked") return { status: 200, body: { ok: true, already: true } };
    if (b.start < new Date().toISOString()) return { status: 400, body: { error: "This call has already happened." } };
    const list = load();
    const item = list.find((x) => x.id === b.id);
    item.status = "cancelled";
    item.cancelledAt = new Date().toISOString();
    save(list);
    return { status: 200, body: { ok: true }, booking: item };
  }).then((r) => {
    if (r.booking) cancelEmails(r.booking).catch((e) => console.error("[booking]", e.message));
    return r;
  });
}

module.exports = { slots, create, lookup, cancel, _internals: { allSlots, easternToUtc, describe, DATA_DIR } };
