const express = require("express");
const path = require("path");
const Stripe = require("stripe");
const { sendOrderEmails, emailStatus } = require("./lib/order-emails");

const app = express();
const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");

// Stripe is only switched on when STRIPE_SECRET_KEY is set (Railway → Variables).
const STRIPE_KEY = (process.env.STRIPE_SECRET_KEY || "").trim();
const stripe = STRIPE_KEY ? new Stripe(STRIPE_KEY) : null;

// Prices live here on the server so a customer can't change them in the browser.
// Amounts are in cents.
const PRODUCTS = {
  posterity: {
    name: "Posterity",
    description: "90 capsules · Dietary supplement",
    amount: 3999,
    image: "/images/posterity-bottle.png",
  },
  epimens: {
    name: "Epimens",
    description: "60 capsules · Dietary supplement",
    amount: 3999,
    image: "/images/epimens-bottle.png",
  },
};

const SHIPPING = {
  std: {
    display_name: "Standard shipping (United States)",
    amount: 500,
    days: [1, 2],
    countries: ["US"],
  },
  intl: {
    display_name: "International shipping",
    amount: 3000,
    days: [4, 7],
    countries: require("./lib/international-countries.json"),
  },
};

const MAX_QTY = 10;

// Stripe calls this after a payment goes through. It must read the raw body
// (before express.json) so the signature can be checked.
const WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || "").trim();
app.post(
  "/api/stripe-webhook",
  express.raw({ type: "application/json", limit: "1mb" }),
  async (req, res) => {
    if (!stripe || !WEBHOOK_SECRET) {
      return res.status(503).send("Webhook not configured");
    }
    let event;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        req.headers["stripe-signature"],
        WEBHOOK_SECRET
      );
    } catch (err) {
      console.error("Webhook signature check failed:", err.message);
      return res.status(400).send("Bad signature");
    }
    const session = event.data.object;
    const paid =
      (event.type === "checkout.session.completed" && session.payment_status === "paid") ||
      event.type === "checkout.session.async_payment_succeeded";
    if (paid) {
      try {
        await sendOrderEmails(session, PRODUCTS);
        console.log("Order emails sent for", session.id);
      } catch (err) {
        console.error("Order emails failed for", session.id, "-", err.message);
        // A failure makes Stripe retry later; emails already sent aren't repeated.
        return res.status(500).send("Email failed");
      }
    }
    res.json({ received: true });
  }
);

app.use(express.json({ limit: "10kb" }));

// Quick check that payments are switched on. Never shows the key itself.
app.get("/api/status", (req, res) => {
  const key = (process.env.STRIPE_SECRET_KEY || "").trim();
  res.set("Cache-Control", "no-store");
  res.json({
    payments: Boolean(stripe),
    keyType: !key
      ? "missing"
      : /^(sk|rk)_test_/.test(key)
      ? "test"
      : /^(sk|rk)_live_/.test(key)
      ? "live"
      : "unrecognized (check for extra spaces or quotes)",
    webhook: Boolean(WEBHOOK_SECRET),
    emails: emailStatus(),
    commit: (process.env.RAILWAY_GIT_COMMIT_SHA || "").slice(0, 7) || null,
  });
});

app.post("/api/checkout", async (req, res) => {
  if (!stripe) {
    return res
      .status(503)
      .json({ error: "Payments aren't set up yet. Please try again soon." });
  }

  const body = req.body || {};
  const qty = (v) => {
    const n = Number.parseInt(v, 10);
    return Number.isInteger(n) && n >= 0 && n <= MAX_QTY ? n : 0;
  };
  const quantities = {
    posterity: qty(body.posterity),
    epimens: qty(body.epimens),
  };
  // Shipping is set by the country the customer picks; Stripe's page then
  // only accepts an address in that country, so the rate always matches.
  const country = String(body.country || "US").toUpperCase();
  const ship = country === "US" ? "std" : "intl";
  if (ship === "intl" && !SHIPPING.intl.countries.includes(country)) {
    return res.status(400).json({ error: "We can't ship to that country yet." });
  }

  const origin =
    process.env.PUBLIC_URL ||
    `${req.headers["x-forwarded-proto"] || req.protocol}://${req.get("host")}`;

  const line_items = Object.entries(quantities)
    .filter(([, n]) => n > 0)
    .map(([key, n]) => {
      const p = PRODUCTS[key];
      return {
        quantity: n,
        price_data: {
          currency: "usd",
          unit_amount: p.amount,
          product_data: {
            name: p.name,
            description: p.description,
            images: [origin + p.image],
          },
        },
      };
    });

  if (line_items.length === 0) {
    return res.status(400).json({ error: "Your cart is empty." });
  }

  const s = SHIPPING[ship];

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items,
      shipping_address_collection: { allowed_countries: [country] },
      shipping_options: [
        {
          shipping_rate_data: {
            type: "fixed_amount",
            display_name: s.display_name,
            fixed_amount: { amount: s.amount, currency: "usd" },
            delivery_estimate: {
              minimum: { unit: "business_day", value: s.days[0] },
              maximum: { unit: "business_day", value: s.days[1] },
            },
          },
        },
      ],
      phone_number_collection: { enabled: true },
      metadata: {
        posterity: String(quantities.posterity),
        epimens: String(quantities.epimens),
      },
      allow_promotion_codes: true,
      // Turn on once Stripe Tax is set up in the Stripe dashboard.
      automatic_tax: { enabled: process.env.STRIPE_AUTOMATIC_TAX === "true" },
      success_url: `${origin}/order-success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/checkout`,
    });
    res.json({ url: session.url });
  } catch (err) {
    console.error("Stripe checkout error:", err.message);
    res
      .status(500)
      .json({ error: "We couldn't start checkout. Please try again." });
  }
});

// ---- Call booking (/book) ----
const bookings = require("./lib/bookings");
// A light limit on new bookings and cancellations: 10 per address per hour.
const hits = new Map();
function limited(req) {
  const ip = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3600000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > 10;
}
const siteOrigin = (req) =>
  process.env.PUBLIC_URL ||
  `${req.headers["x-forwarded-proto"] || req.protocol}://${req.get("host")}`;

// The booking page is private: it only opens with the secret key from the link
// you share (Railway → Variables → BOOKING_ACCESS_KEY). Without it, /book looks
// like any missing page and the booking API refuses requests.
const crypto = require("crypto");
const BOOKING_KEY = (process.env.BOOKING_ACCESS_KEY || "").trim();
function hasKey(req) {
  const given = String(req.query.k || req.get("x-booking-key") || "");
  if (!BOOKING_KEY || given.length !== BOOKING_KEY.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(BOOKING_KEY));
}
const notFound = (res) => res.status(404).sendFile(path.join(PUBLIC_DIR, "index.html"));
function sendBookPage(req, res) {
  // Cancel links from confirmation emails work without the key; they carry
  // their own private code for one booking.
  if (!hasKey(req) && !req.query.cancel) return notFound(res);
  res.set("Cache-Control", "no-store");
  res.set("X-Robots-Tag", "noindex, nofollow");
  res.set("Referrer-Policy", "no-referrer");
  res.sendFile(path.join(PUBLIC_DIR, "book.html"));
}
app.get(["/book", "/book.html"], sendBookPage);

app.get("/api/booking/slots", (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!hasKey(req)) return res.status(404).json({ error: "Not found" });
  try {
    res.json(bookings.slots());
  } catch (err) {
    console.error("[booking] slots failed:", err.message);
    res.status(500).json({ error: "We couldn’t load the calendar. Please refresh the page." });
  }
});

app.post("/api/booking", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const body = req.body || {};
  // Hidden field that people never see; bots that fill it in are ignored.
  if (!hasKey(req)) return res.status(404).json({ error: "Not found" });
  if (body.website) return res.json({ ok: true });
  if (limited(req)) return res.status(429).json({ error: "Too many attempts. Please try again in an hour." });
  try {
    const r = await bookings.create(body, siteOrigin(req));
    res.status(r.status).json(r.body);
  } catch (err) {
    console.error("[booking] create failed:", err.message);
    res.status(500).json({ error: "We couldn’t save your booking. Please try again." });
  }
});

app.get("/api/booking/lookup", (req, res) => {
  res.set("Cache-Control", "no-store");
  const r = bookings.lookup(req.query.code);
  res.status(r.status).json(r.body);
});

app.post("/api/booking/cancel", async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (limited(req)) return res.status(429).json({ error: "Too many attempts. Please try again in an hour." });
  try {
    const r = await bookings.cancel((req.body || {}).code);
    res.status(r.status).json(r.body);
  } catch (err) {
    console.error("[booking] cancel failed:", err.message);
    res.status(500).json({ error: "We couldn’t cancel the call. Please reply to your confirmation email instead." });
  }
});

// Serve pages and images. "extensions" lets /epimens load epimens.html.
app.use(
  express.static(PUBLIC_DIR, {
    extensions: ["html"],
    maxAge: "1h",
    // Pages always re-check with the server so updates show right away;
    // images can still be cached for an hour.
    setHeaders: (res, filePath) => {
      if (filePath.endsWith(".html")) {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  })
);

// Anything else: show the Posterity home page with a 404 status.
app.use((req, res) => {
  res.status(404).sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.listen(PORT, () => {
  console.log(
    `AuraVitae site running on port ${PORT}` +
      (stripe ? "" : " (payments off: STRIPE_SECRET_KEY not set)")
  );
});
