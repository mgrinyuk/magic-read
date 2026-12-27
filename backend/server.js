import {firebaseAuth} from "./lib/fcm.js";
import {testApplePush,testAndroidPush} from "./lib/appleTest.js";
import {appleAuth} from "./lib/apns.js";
import {eligible,localized,newsPush} from "./lib/news.js";
import { registerProDecks } from "./lib/proDecks.js";
import { segmentWords } from "./services/segmentWords.js";
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import rateLimit from "express-rate-limit";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { translateText, translateBatch } from "./services/translateService.js";
import { fetchTranscript } from "./services/captionService.js";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";
import textToSpeech from "@google-cloud/text-to-speech";
import { pinyin } from "pinyin-pro";
import { google } from "googleapis";
import PDFDocument from "pdfkit";
import Papa from "papaparse";
import Stripe from "stripe";
import kuromoji from "kuromoji";
import wanakana from "wanakana";
import { decideTextOpen, isLifetimeOfferEligible, normalizeTextKey } from "./lib/planRules.js";
import { getActivityRpcArgs, resolveActivityDay } from "./lib/activityRules.js";
import { buildBugReportEmail, MAX_REPORT_LENGTH, sanitizeReportContext } from "./lib/bugReport.js";
import { isShareToken, planDeckImport } from "./lib/deckShareRules.js";
import {
  isAssignmentToken,
  MAX_STUDENTS_PER_ASSIGNMENT,
  speechCheckLimit,
  summarizeStudent,
  validateAssignmentInput,
  validateAttempt
} from "./lib/assignmentRules.js";
import { isAppleIapReady, verifyAppleTransaction } from "./lib/appleIap.js";
import {
  TBANK_PLANS,
  createTbankOrderId,
  parseTbankOrderId,
  createTbankToken,
  verifyTbankToken
} from "./lib/tbank.js";


dotenv.config();

// --- Stripe (billing) config ---
// STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and the three plan prices
// (STRIPE_PRICE_MONTHLY / STRIPE_PRICE_ANNUAL / STRIPE_PRICE_LIFETIME) live in
// .env (and must also be set in the Render dashboard). The webhook secret is
// only used to verify incoming webhook signatures.
const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

/* ============================================================
   STRIPE BILLING — summary of what was added
   ------------------------------------------------------------
   Backend (this file):
     • `stripe` npm dependency + client init (above).
     • POST /api/stripe-webhook   — raw-body Stripe webhook, registered
       BEFORE express.json(); flips profiles.plan between 'pro'/'free'.
     • POST /api/create-checkout-session — auth-gated; takes a priceType
       ('monthly' | 'annual' | 'lifetime') and creates a Stripe Checkout
       session (subscription for monthly/annual, payment for lifetime) and
       stores stripe_customer_id.
   Frontend: "Upgrade to Pro ✨" button opens a 3-plan picker in the profile
     dropdown; plan lookup + checkout redirect in app.js.
   SQL: see the "Stripe setup — run separately" block at the bottom of
     pronunciation-setup.sql (adds profiles.stripe_customer_id).

   WHAT YOU NEED TO DO IN THE STRIPE DASHBOARD:
     1. Create your plan Prices (Dashboard → Products): a recurring monthly
        price, a recurring annual price, and a one-time lifetime price. Copy
        each id into STRIPE_PRICE_MONTHLY / STRIPE_PRICE_ANNUAL /
        STRIPE_PRICE_LIFETIME (.env locally + Render env vars).
     2. Add STRIPE_SECRET_KEY (Developers → API keys).
     3. Create a webhook endpoint pointing to
        https://magic-read.onrender.com/api/stripe-webhook
        listening for: checkout.session.completed,
        customer.subscription.updated, customer.subscription.deleted.
        Copy its signing secret into STRIPE_WEBHOOK_SECRET.
   ============================================================ */

const supabase = createSupabaseClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);

// Privileged client for server-side reads/writes that must bypass RLS
// (entitlement lookups + usage metering). Falls back to the anon client if
// no service-role key is set, but the pronunciation quota needs the service key.
const hasSupabaseServiceRole = Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY);
const supabaseAdmin = process.env.SUPABASE_SERVICE_ROLE_KEY
  ? createSupabaseClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
  : supabase;

// --- Azure Speech (pronunciation assessment) config ---
const AZURE_SPEECH_KEY = process.env.AZURE_SPEECH_KEY;
const AZURE_SPEECH_REGION = process.env.AZURE_SPEECH_REGION;
// Fixed Free limits mirror 21-free-plan.sql.
const FREE_DAILY_PRONUNCIATION_LIMIT = 5;
// Ceiling on a trial day's speaking. Chosen from the real distribution — median
// 10 a day, ninetieth percentile 52 — so ordinary practice never meets it; it
// only catches the outliers, one of which reached 401 in a single day.
const TRIAL_DAILY_PRONUNCIATION_LIMIT = Number(process.env.TRIAL_DAILY_PRONUNCIATION_LIMIT || 300);
const FREE_DAILY_TEXT_LIMIT = 2;
const FREE_MAX_SAVED_TEXTS = 3;
const FREE_MAX_DECKS = 2;
const FREE_MAX_CARDS = 50;
const FREE_VIDEO_TRIAL_LIMIT = Number(process.env.FREE_VIDEO_TRIAL_LIMIT || 3);
// Abuse caps for third-party-billed APIs (Google TTS / Translate). Generous on
// purpose: normal free-tier app usage stays far below them; they only stop
// direct API calls from burning money on a free account.
const FREE_DAILY_TTS_LIMIT = Number(process.env.FREE_DAILY_TTS_LIMIT || 300);
const FREE_DAILY_TRANSLATE_LIMIT = Number(process.env.FREE_DAILY_TRANSLATE_LIMIT || 300);
const LIFETIME_OFFER_ENABLED = process.env.LIFETIME_OFFER_ENABLED === "true";
const LIFETIME_OFFER_WINDOW_DAYS = Number(process.env.LIFETIME_OFFER_WINDOW_DAYS || 7);
const TBANK_TERMINAL_KEY = process.env.TBANK_TERMINAL_KEY;
const TBANK_PASSWORD = process.env.TBANK_PASSWORD;
const TBANK_API_URL = process.env.TBANK_API_URL || "https://securepay.tinkoff.ru/v2";
const TBANK_NOTIFICATION_URL = process.env.TBANK_NOTIFICATION_URL ||
  "https://magic-read.onrender.com/api/tbank/notification";
const TBANK_RETURN_URL = process.env.TBANK_RETURN_URL || "https://magicread.app";
const GOOGLE_PLAY_PACKAGE_NAME = process.env.GOOGLE_PLAY_PACKAGE_NAME || "com.magicread.app";
const GOOGLE_PLAY_PRODUCTS = {
  monthly: process.env.GOOGLE_PLAY_PRODUCT_MONTHLY || "magic_read_pro_monthly",
  annual: process.env.GOOGLE_PLAY_PRODUCT_ANNUAL || "magic_read_pro_annual"
};
const GOOGLE_SIGN_IN_WEB_CLIENT_ID = process.env.GOOGLE_SIGN_IN_WEB_CLIENT_ID || "";
const GOOGLE_PLAY_PRODUCT_TO_TIER = Object.fromEntries(
  Object.entries(GOOGLE_PLAY_PRODUCTS).map(([tier, productId]) => [productId, tier])
);
let googlePlayCredentials = null;
try {
  const rawGooglePlayCredentials = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ||
    process.env.GOOGLE_PLAY_KEY_JSON;
  if (rawGooglePlayCredentials) {
    googlePlayCredentials = JSON.parse(rawGooglePlayCredentials);
    console.log("[Google Play] Credentials loaded for:", googlePlayCredentials.client_email || "(no client_email)");
  }
} catch (error) {
  console.error("[Google Play] Failed to parse service account JSON:", error.message);
}

async function isTbankReady() {
  if (!TBANK_TERMINAL_KEY || !TBANK_PASSWORD) return false;
  const { error } = await supabaseAdmin
    .from("tbank_payments")
    .select("payment_id")
    .limit(1);
  return !error;
}

function isGooglePlayReady() {
  return !!googlePlayCredentials && !!GOOGLE_PLAY_PACKAGE_NAME;
}

function getGooglePlayPublisher() {
  const auth = new google.auth.GoogleAuth({
    credentials: googlePlayCredentials,
    scopes: ["https://www.googleapis.com/auth/androidpublisher"]
  });
  return google.androidpublisher({ version: "v3", auth });
}

// Centralized plan resolver. Returns the user's *effective* plan, honoring the
// 7-day welcome-week trial: a user is treated as 'pro' if they're a paid pro OR
// still inside their trial window. Use this everywhere instead of reading
// profiles.plan directly.
async function getUserPlan(userId, strict = false) {
  const { data: profile, error } = await supabaseAdmin
    .from("profiles")
    .select("plan, trial_ends_at, created_at, plan_ends_at, plan_provider")
    .eq("id", userId)
    .maybeSingle();
  if (strict && (error || !profile)) throw Error("Profile unavailable");
  if (error) console.error("[Plan] profile lookup error:", error.message);

  const storedPlan = profile?.plan || "free";
  const planEndsAt = profile?.plan_ends_at || null;
  const planProvider = profile?.plan_provider || null;
  const lifetimeProvider = planProvider === "lifetime" || planProvider === "forever";
  const paidPlanActive = storedPlan === "pro" &&
    (lifetimeProvider || !planEndsAt || new Date(planEndsAt) > new Date());
  const plan = paidPlanActive ? "pro" : "free";
  const trialEndsAt = profile?.trial_ends_at || null;
  const trialActive =
    !paidPlanActive && !!trialEndsAt && new Date(trialEndsAt) > new Date();
  const effectivePlan = paidPlanActive || trialActive ? "pro" : "free";
  const lifetimeOfferEligible = isLifetimeOfferEligible({
    enabled: LIFETIME_OFFER_ENABLED,
    plan,
    trialEndsAt,
    windowDays: LIFETIME_OFFER_WINDOW_DAYS
  });
  return {
    plan,
    planEndsAt,
    planProvider,
    isPaidPro: paidPlanActive,
    isLifetimePro: paidPlanActive && (lifetimeProvider || (planProvider === "stripe" && !planEndsAt)),
    trialEndsAt,
    trialActive,
    effectivePlan,
    lifetimeOfferEligible,
    accountCreatedAt: profile?.created_at || null
  };
}

// Server-side cap for third-party-billed APIs. Pro/trial users are unlimited;
// free users get a per-day cap per kind ("tts" | "translate"). Returns true if
// the request may proceed; otherwise it has already sent the 429. Fails open on
// storage errors so a missing table can't take the feature down for everyone.
// Pro/trial status for the per-request gates (API caps, deck quota). Only a
// "pro" answer is remembered, for a minute: someone who just paid is never
// held back by a stale "free", and a lapsed Pro keeps access a minute longer.
const PRO_CACHE_MS = 60 * 1000;
const proUntil = new Map();

async function isProCached(userId) {
  const now = Date.now();
  if ((proUntil.get(userId) || 0) > now) return true;
  const { effectivePlan } = await getUserPlan(userId);
  if (effectivePlan !== "pro") return false;
  if (proUntil.size > 5000) proUntil.clear();
  proUntil.set(userId, now + PRO_CACHE_MS);
  return true;
}

async function enforceFreeApiCap(req, res, kind, limit) {
  try {
    const userId = req.user.id;
    const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
    const readUsage = () => supabaseAdmin
      .from("api_usage")
      .select("count")
      .eq("user_id", userId)
      .eq("day", day)
      .eq("kind", kind)
      .maybeSingle();
    // Counting never holds up the request: the user is waiting for audio or
    // a translation, and the count only matters for the next request.
    const writeUsage = (used) => supabaseAdmin
      .from("api_usage")
      .upsert({ user_id: userId, day, kind, count: used + 1 }, { onConflict: "user_id,day,kind" })
      .then(({ error }) => { if (error) console.error(`[ApiCap] ${kind} increment error:`, error.message); });

    // Pro/trial users are never limited, but their usage is recorded too.
    if (await isProCached(userId)) {
      readUsage()
        .then(({ data: row }) => writeUsage(row?.count || 0))
        .catch(e => console.error(`[ApiCap] ${kind} count error:`, e.message));
      return true;
    }

    const { data: row, error } = await readUsage();
    if (error) {
      console.error(`[ApiCap] ${kind} lookup error:`, error.message);
      return true;
    }

    const used = row?.count || 0;
    if (used >= limit) {
      res.status(429).json({
        error: "You've reached today's free limit. Upgrade to Pro for unlimited use.",
        code: `${kind.toUpperCase()}_QUOTA_EXCEEDED`,
        used,
        limit
      });
      return false;
    }

    writeUsage(used).catch(e => console.error(`[ApiCap] ${kind} count error:`, e.message));
    return true;
  } catch (e) {
    console.error(`[ApiCap] ${kind} error:`, e.message);
    return true;
  }
}

// Remember which shell a user last opened the app in. The store consoles each
// only see their own platform and the website's analytics skips the native
// shells, so without this there is no single view of who is on iOS, Android or
// the web. One write per user per hour is plenty for that question.
const PLATFORM_WRITE_INTERVAL_MS = 60 * 60 * 1000;
const PLATFORMS = new Set(["ios", "android", "web"]);
const lastPlatformWrite = new Map();

function recordPlatform(userId, header) {
  const platform = String(header || "").toLowerCase();
  if (!userId || !PLATFORMS.has(platform)) return;

  const now = Date.now();
  const written = lastPlatformWrite.get(userId);
  if (written && now - written < PLATFORM_WRITE_INTERVAL_MS) return;

  if (lastPlatformWrite.size > 5000) {
    for (const [id, at] of lastPlatformWrite) {
      if (now - at >= PLATFORM_WRITE_INTERVAL_MS) lastPlatformWrite.delete(id);
    }
  }
  lastPlatformWrite.set(userId, now);

  // Deliberately not awaited: knowing the platform is never worth slowing down
  // or failing the request the user actually made.
  supabaseAdmin
    .from("profiles")
    .update({ last_platform: platform, last_seen_at: new Date().toISOString() })
    .eq("id", userId)
    .then(({ error }) => {
      if (error) console.error("[Platform] update failed:", error.message);
    });
}

// Attaches req.user from a Bearer JWT; silently treats invalid tokens as guests.
// Checking a token is a round trip to Supabase, and reading aloud or saving a
// word makes several requests in a row, each waiting on it. A verified token
// is trusted again for up to 2 minutes (never past its own expiry).
const USER_CACHE_MS = 2 * 60 * 1000;
const userByToken = new Map();

function tokenExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    return payload.exp ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

async function extractUser(req, _res, next) {
  req.user = null;
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    const token = auth.slice(7);
    const now = Date.now();
    const hit = userByToken.get(token);
    if (hit && hit.until > now) {
      req.user = hit.user;
    } else {
      try {
        const { data } = await supabase.auth.getUser(token);
        req.user = data?.user ?? null;
        if (req.user) {
          if (userByToken.size > 5000) {
            for (const [t, v] of userByToken) if (v.until <= now) userByToken.delete(t);
            if (userByToken.size > 5000) userByToken.clear();
          }
          const until = Math.min(now + USER_CACHE_MS, tokenExpiryMs(token) || now);
          if (until > now) userByToken.set(token, { user: req.user, until });
        }
      } catch {
        // network hiccup — treat as guest
      }
    }
  }
  recordPlatform(req.user?.id, req.headers["x-client"]);
  next();
}

// Baseline protection for all endpoints (300 req / 15 min per IP).
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many requests, please try again later." }
});

function requireAdmin(req, res, next) {
  // Compared with `!==`, an unset ADMIN_SECRET let a request with no header
  // through: undefined !== undefined is false. Refuse outright when there's no
  // secret, and compare in constant time so the response doesn't leak how much
  // of a guess matched.
  const expected = Buffer.from(process.env.ADMIN_SECRET || "");
  const given = Buffer.from(String(req.headers["x-admin-secret"] || ""));
  const ok = expected.length >= 16 && given.length === expected.length &&
    crypto.timingSafeEqual(given, expected);
  if (!ok) return res.status(403).json({ error: "Forbidden" });
  next();
}

// App APIs are for signed-in users only.
function requireUser(req, res, next) {
  if (!req.user) {
    return res.status(401).json({
      error: "Please sign in to continue.",
      code: "NO_AUTH"
    });
  }
  next();
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


const cedictMap = process.env.LOAD_CEDICT === "true" ? loadCedict() : {};

//env
const sheets = google.sheets({
  version: "v4",
  auth: process.env.GOOGLE_SHEETS_API_KEY
});

//dictionary
function loadCedict() {
  try {
    const filePath = path.join(__dirname, "data", "dictionaries", "cedict_ts.u8");
    const content = fs.readFileSync(filePath, "utf-8");

    const map = {};

    const lines = content.split("\n");

    for (const line of lines) {
      const trimmed = line.trim();

      if (!trimmed || trimmed.startsWith("#")) continue;

      // format:
      // traditional simplified [pinyin] /definition 1/definition 2/
      const match = trimmed.match(/^(\S+)\s+(\S+)\s+\[(.+?)\]\s+\/(.+)\/$/);

      if (!match) continue;

      const traditional = match[1];
      const simplified = match[2];
      const pinyinRaw = match[3];
      const definitionsRaw = match[4];

      const definitions = definitionsRaw
        .split("/")
        .map(d => d.trim())
        .filter(Boolean);

      const entry = {
        traditional,
        simplified,
        pinyinNumbered: pinyinRaw,
        definitions
      };

      if (!map[simplified]) {
        map[simplified] = [];
      }

      map[simplified].push(entry);
    }

    console.log(`Loaded CC-CEDICT entries for ${Object.keys(map).length} simplified forms`);
    return map;
  } catch (error) {
    console.error("Could not load CC-CEDICT:", error);
    return {};
  }
}

const GRAMMAR_SHEET_ID = process.env.GRAMMAR_SHEET_ID;
const app = express();
// Requests reach the app through Cloudflare and then Render's proxy, which
// pass the visitor's address in X-Forwarded-For ("visitor, cloudflare").
// Without this, req.ip was a proxy's address, so the rate limiters below
// counted every visitor as one ("ERR_ERL_UNEXPECTED_X_FORWARDED_FOR" at
// startup). Trust exactly those two hops: trusting more would let a client
// prepend a fake address to dodge the limits.
app.set("trust proxy", 2);
let googleCredentials;
try {
  if (process.env.GOOGLE_TTS_KEY_JSON) {
    googleCredentials = JSON.parse(process.env.GOOGLE_TTS_KEY_JSON);
    console.log("[TTS] Credentials loaded for:", googleCredentials.client_email || "(no client_email)");
  } else {
    console.warn("[TTS] GOOGLE_TTS_KEY_JSON is not set — will fail at runtime");
  }
} catch (err) {
  console.error("[TTS] Failed to parse GOOGLE_TTS_KEY_JSON:", err.message);
}

const ttsClient = new textToSpeech.TextToSpeechClient({
  credentials: googleCredentials
});


app.use(cors());

// `extensions: ["html"]` lets clean URLs work — /english serves english.html.
// It only kicks in when the exact path isn't found, so existing links are safe.
app.use(express.static(path.join(__dirname, "..", "frontend"), { extensions: ["html"] }));

app.get("/api/auth/google-config", (_req, res) => {
  res.json({
    webClientId: GOOGLE_SIGN_IN_WEB_CLIENT_ID
  });
});

/* -----------------------------
   STRIPE WEBHOOK
   MUST be registered with the raw body parser and BEFORE the global
   express.json() middleware below — Stripe signature verification needs
   the exact raw request bytes. Uses supabaseAdmin (service role) to flip
   the user's plan based on subscription lifecycle events.
----------------------------- */
async function setPlanByCustomer(customerId, plan) {
  if (!customerId) return;
  let { error } = await supabaseAdmin
    .from("profiles")
    .update({ plan, plan_ends_at: null, plan_provider: plan === "pro" ? "stripe" : null })
    .eq("stripe_customer_id", customerId);
  if (error?.message?.includes("plan_ends_at") || error?.message?.includes("plan_provider")) {
    ({ error } = await supabaseAdmin.from("profiles").update({ plan }).eq("stripe_customer_id", customerId));
  }
  if (error) console.error(`[Stripe] failed to set plan=${plan} for customer ${customerId}:`, error.message);
}

app.post("/api/stripe-webhook", express.raw({ type: "application/json" }), async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(503).send("Billing not configured");
  }

  const sig = req.headers["stripe-signature"];
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.error("[Stripe] webhook signature verification failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    switch (event.type) {
      case "checkout.session.completed": {
        // Fires for both subscriptions and one-time lifetime payments. Flip to
        // pro. Prefer the customer id; fall back to client_reference_id (the
        // Supabase user id we set when creating the session) — important for
        // the lifetime case (mode === 'payment').
        const session = event.data.object;
        if (session.customer) {
          await setPlanByCustomer(session.customer, "pro");
        } else if (session.client_reference_id) {
          let { error } = await supabaseAdmin
            .from("profiles")
            .update({ plan: "pro", plan_ends_at: null, plan_provider: "stripe" })
            .eq("id", session.client_reference_id);
          if (error?.message?.includes("plan_ends_at") || error?.message?.includes("plan_provider")) {
            ({ error } = await supabaseAdmin.from("profiles").update({ plan: "pro" }).eq("id", session.client_reference_id));
          }
          if (error) console.error("[Stripe] failed to set pro by user id:", error.message);
        }
        break;
      }
      case "customer.subscription.updated": {
        const sub = event.data.object;
        const plan = sub.status === "active" || sub.status === "trialing" ? "pro" : "free";
        // active → pro; canceled / past_due / unpaid / incomplete → free
        await setPlanByCustomer(sub.customer, plan);
        break;
      }
      case "customer.subscription.deleted": {
        const sub = event.data.object;
        await setPlanByCustomer(sub.customer, "free");
        break;
      }
      default:
        // ignore other event types
        break;
    }
  } catch (err) {
    console.error("[Stripe] webhook handler error:", err.message);
    // Still 200 so Stripe doesn't retry on our internal bug; we logged it.
  }

  res.json({ received: true });
});

app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(globalLimiter);

app.post("/api/delete-account", extractUser, requireUser, async (req, res) => {
  if (!hasSupabaseServiceRole) {
    return res.status(503).json({
      error: "Account deletion is not configured on this server."
    });
  }

  try {
    const { error } = await supabaseAdmin.auth.admin.deleteUser(req.user.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (error) {
    console.error("[Account] Delete account error:", error.message);
    res.status(500).json({
      error: "Could not delete account. Please contact support@magicread.app."
    });
  }
});

// parsing texts
app.get("/api/game-texts", async (req, res) => {
  try {
    const lang = (req.query.lang || "zh").trim();

    const response = await fetch(process.env.GAME_TEXTS_SHEET_URL);
    const csv = await response.text();

    const parsed = Papa.parse(csv, {
      header: true,
      skipEmptyLines: true
    });

    const texts = parsed.data
      .filter(row => (row.lang || "").trim() === lang)
      .map(row => ({
        id: row.id,
        title: row.title,
        level: row.level,
        topic: row.topic,
        image: (row.image || "").trim(),
        cardCount: Number(row.sentence_count) || 0
      }));

    res.json({ texts });
  } catch (error) {
    console.error("Game texts load error:", error);
    res.status(500).json({ error: "Could not load sheet" });
  }
});

function drawCharacterGrid(doc, items, fontPath, titleText) {
  // A4 = 595 × 842 pts. Compute layout from actual page dimensions.
  const PAGE_W  = 595;
  const PAGE_H  = 842;
  const boxSize = 32;
  const marginH = 40;         // left & right margin
  const startY  = 70;         // title lives in the 0–70 zone
  const marginB = 40;         // bottom margin

  const cols    = Math.floor((PAGE_W - marginH * 2) / boxSize);   // 16
  const rows    = Math.floor((PAGE_H - startY - marginB) / boxSize); // 22
  const startX  = Math.round((PAGE_W - cols * boxSize) / 2);      // centres grid ≈ 42
  const fontSize = Math.round(22 * (boxSize / 40));               // 18 (scaled from 22)

  const totalPages = Math.max(1, Math.ceil(items.length / rows));

  for (let page = 0; page < totalPages; page++) {
    if (page > 0) doc.addPage();

    doc.font("Helvetica-Bold").fontSize(16).fillColor("#333").text(titleText, startX, 40);

    const pageItems = items.slice(page * rows, page * rows + rows);

    for (let row = 0; row < rows; row++) {
      const item = pageItems[row];

      for (let col = 0; col < cols; col++) {
        const x = startX + col * boxSize;
        const y = startY  + row * boxSize;

        doc.rect(x, y, boxSize, boxSize).stroke("#999");
        doc.moveTo(x + boxSize / 2, y).lineTo(x + boxSize / 2, y + boxSize).stroke("#ccc");
        doc.moveTo(x, y + boxSize / 2).lineTo(x + boxSize, y + boxSize / 2).stroke("#ccc");
        doc.moveTo(x, y).lineTo(x + boxSize, y + boxSize).stroke("#ddd");
        doc.moveTo(x + boxSize, y).lineTo(x, y + boxSize).stroke("#ddd");

        const currentChar = item?.[col];

        if (currentChar) {
          if (fs.existsSync(fontPath)) {
            doc.font(fontPath);
          } else {
            doc.font("Helvetica");
          }

          doc.fontSize(fontSize).fillColor("#333").text(currentChar, x, y + 4, {
            width: boxSize,
            align: "center",
            lineBreak: false
          });
        }
      }
    }
  }
}

// Picture search for flashcards. Cards store the photo's URL rather than a copy,
// so there is no upload, no bucket and no user-supplied imagery to moderate —
// which matters because decks get shared and assigned to classes.
const PEXELS_API_KEY = process.env.PEXELS_API_KEY || "";
const imageSearchLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many searches, please slow down." }
});

app.get("/api/image-search", imageSearchLimiter, extractUser, requireUser, async (req, res) => {
  try {
    const query = String(req.query.q || "").trim().slice(0, 100);
    if (!query) return res.status(400).json({ error: "Search term is required" });

    const source = req.query.source === "illustrations" ? "openverse" : "pexels";
    if (source === "pexels" && !PEXELS_API_KEY) {
      return res.status(503).json({ error: "Photo search isn't configured.", code: "NOT_CONFIGURED" });
    }

    const url = source === "openverse"
      ? "https://api.openverse.org/v1/images/?q=" + encodeURIComponent(query) +
        "&page_size=12&category=illustration&license_type=commercial&filter_dead=true&mature=false"
      : "https://api.pexels.com/v1/search?per_page=12&orientation=square&query=" + encodeURIComponent(query);
    const response = await fetch(url, source === "pexels"
      ? { headers: { Authorization: PEXELS_API_KEY } }
      : { headers: { "User-Agent": "MagicRead/1.0 (https://magicread.app)" } });

    if (!response.ok) {
      console.error(`[ImageSearch] ${source} responded`, response.status);
      return res.status(502).json({ error: "Picture search is unavailable right now." });
    }

    const data = await response.json();
    // Keep provider payloads private to the server and return only card fields.
    const photos = source === "openverse"
      ? (data.results || []).map((p) => ({
          id: p.id,
          thumb: p.thumbnail || p.url || "",
          full: p.url || p.thumbnail || "",
          alt: p.title || query,
          credit: JSON.stringify({
            provider: "Openverse",
            creator: p.creator || "",
            creatorUrl: p.creator_url || "",
            license: p.license === "pdm"
              ? "Public Domain Mark"
              : p.license === "cc0"
                ? "CC0"
                : `CC ${String(p.license || "").toUpperCase()}${p.license_version ? ` ${p.license_version}` : ""}`,
            licenseUrl: p.license_url || "",
            sourceUrl: p.foreign_landing_url || p.url || ""
          })
        }))
      : (data.photos || []).map((p) => ({
          id: p.id,
          thumb: p.src?.medium || p.src?.small || "",
          full: p.src?.large || p.src?.medium || "",
          alt: p.alt || query,
          credit: p.photographer || "",
          creditUrl: p.photographer_url || ""
        }));
    res.json({ photos });
  } catch (e) {
    console.error("[ImageSearch] error:", e.message);
    res.status(500).json({ error: "Picture search failed." });
  }
});

app.post("/api/create-writing-sheet", extractUser, requireUser, async (req, res) => {
  try {
    if ((await getUserPlan(req.user.id)).effectivePlan !== "pro") {
      return res.status(403).json({ error: "Writing sheets are a Pro feature.", code: "PRO_FEATURE" });
    }
    const { text, sourceLang } = req.body || {};

    if (!text) {
      return res.status(400).json({ error: "Text is required" });
    }

    const lang = (sourceLang || "zh").trim();

    const filename = `writing-sheet-${lang}.pdf`;
    const doc = new PDFDocument({ size: "A4", margin: 40 });

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    doc.pipe(res);

    if (lang === "ru" || lang === "tr") {
      const words = text
        .split(/\s+/)
        .map(w => w.trim())
        .filter(Boolean);

      const lineStartX = 55;
      const lineEndX = 540;
      const startY = 95;
      const rowHeight = 48;
      const rows = 12;

      const ruFontPath = path.join(__dirname, "fonts", "ClassRoomCursive.ttf");

      doc
        .font("Helvetica-Bold")
        .fontSize(18)
        .fillColor("#333")
        .text("Writing practice", 50, 40);

      for (let row = 0; row < rows; row++) {
        const word = words[row] || "";
        const baselineY = startY + row * rowHeight;

        doc.moveTo(lineStartX, baselineY).lineTo(lineEndX, baselineY).stroke("#999");

        if (word) {
          if (fs.existsSync(ruFontPath)) {
            doc.font(ruFontPath);
          } else {
            doc.font("Times-Italic");
          }

          doc
            .fontSize(28)
            .fillColor("#333")
            .text(word, lineStartX + 6, baselineY - 20, {
              width: 180,
              align: "left",
              lineBreak: false
            });
        }
      }
    } else {
      const words = text
        .split(/[\n,，、;；]+/)
        .map(w => w.trim())
        .filter(Boolean);

      const zhFontPath = path.join(__dirname, "fonts", "NotoSansSC-Regular.ttf");
      drawCharacterGrid(doc, words, zhFontPath, "Chinese writing practice");
    }

    doc.end();
  } catch (error) {
    console.error("Writing sheet error:", error);
    if (!res.headersSent) {
      res.status(500).json({ error: "Could not create writing sheet" });
    }
  }
});

app.use("/worksheets", express.static(path.join(__dirname, "public", "worksheets")));

let grammarCache = {
  zh: { data: null, loadedAt: 0 },
  ru: { data: null, loadedAt: 0 },
  tr: { data: null, loadedAt: 0 },
  de: { data: null, loadedAt: 0 },
  es: { data: null, loadedAt: 0 },
  fr: { data: null, loadedAt: 0 },
  ja: { data: null, loadedAt: 0 }
};

const CACHE_TTL_MS = 5 * 60 * 1000;

function splitIntoSentences(text) {
  const PH = "\x00";
  const protected_text = text
    .replace(/\b(\d+)\. /g, `$1${PH} `)
    .replace(/\b(Mr|Mrs|Ms|Dr|Prof|Jr|Sr|St|vs|etc|e\.g|i\.e|No|Vol|Fig)\./gi, `$1${PH}`);

  return (protected_text.match(/[^.!?。！？]+[.!?。！？]?/g) || [])
    .map(s => s.replace(/\x00/g, ".").trim())
    .filter(Boolean);
}

app.post("/api/split-text", extractUser, requireUser, (req, res) => {
  const { text } = req.body || {};

  if (!text) {
    return res.status(400).json({ error: "Text is required" });
  }

  res.json({ sentences: splitIntoSentences(text) });
});

function segmentChineseText(text) {
  const words = segmentWords(text, "zh");
  return words.map(word => ({
    word,
    pinyin: /[\u4e00-\u9fff]/.test(word)
      ? pinyin(word, { toneType: "symbol", type: "array" }).join(" ")
      : ""
  }));
}

// --- Japanese segmentation (kuromoji morphological analyzer + romaji readings) ---
// kuromoji's in-memory dictionary costs ~300MB RSS — it OOMs a 512MB instance
// alongside CC-CEDICT. Opt in with JA_TOKENIZER=kuromoji only when the server
// has at least 1GB of memory. Without it, Japanese still segments into words
// via Intl.Segmenter; romaji is then limited to kana-only words.
let kuromojiTokenizer = null;
if (process.env.JA_TOKENIZER === "kuromoji") {
  kuromoji
    .builder({ dicPath: path.join(__dirname, "node_modules", "kuromoji", "dict") })
    .build((err, tokenizer) => {
      if (err) {
        console.error("[JA] kuromoji failed to load — falling back to Intl.Segmenter:", err.message);
        return;
      }
      kuromojiTokenizer = tokenizer;
      console.log("[JA] kuromoji tokenizer ready");
    });
} else {
  console.log("[JA] kuromoji disabled (set JA_TOKENIZER=kuromoji to enable full romaji) — using Intl.Segmenter");
}

const JA_SCRIPT = /[\u3040-\u30ff\u3400-\u9fff]/;

function segmentJapaneseText(text) {
  if (kuromojiTokenizer) {
    return kuromojiTokenizer
      .tokenize(text)
      .filter(t => t.surface_form.trim())
      .map(t => {
        // Particles は/へ/を are pronounced wa/e/o.
        const particle = t.pos === "助詞" && { "は": "wa", "へ": "e", "を": "o" }[t.surface_form];
        const reading = t.reading && t.reading !== "*" ? t.reading : t.surface_form;
        return {
          word: t.surface_form,
          pinyin: particle || (JA_SCRIPT.test(t.surface_form) ? wanakana.toRomaji(reading) : "")
        };
      });
  }

  const words = segmentWords(text, "ja");
  return words.map(word => ({
    word,
    // Kana-only words can be romanized without a dictionary; kanji need kuromoji.
    pinyin: /^[\u3040-\u30ff]+$/.test(word) ? wanakana.toRomaji(word) : ""
  }));
}

// Kana is a reliable Japanese marker; Han characters alone mean Chinese.
function detectSegmentLang(text, requested) {
  if (requested === "ja" || requested === "zh") return requested;
  return /[\u3040-\u30ff]/.test(text) ? "ja" : "zh";
}

function segmentText(text, lang) {
  return detectSegmentLang(text, lang) === "ja"
    ? segmentJapaneseText(text)
    : segmentChineseText(text);
}

app.post("/api/segment", extractUser, requireUser, (req, res) => {
  const { text, lang } = req.body;

  if (typeof text !== "string" || !text) {
    return res.status(400).json({ error: "Text is required" });
  }

  try {
    res.json({ words: segmentText(text, lang) });
  } catch (error) {
    console.error("Segmentation route error:", error);
    res.status(500).json({ error: "Segmentation failed" });
  }
});

app.post("/api/segment-many", extractUser, requireUser, (req, res) => {
  const { texts, lang } = req.body;

  if (!Array.isArray(texts) || texts.some(text => typeof text !== "string")) {
    return res.status(400).json({ error: "texts must be an array of strings" });
  }

  try {
    const results = texts.map(text => ({
      text,
      words: segmentText(text, lang)
    }));

    res.json({ results });
  } catch (error) {
    console.error("Batch segmentation error:", error);
    res.status(500).json({ error: "Batch segmentation failed" });
  }
});


app.post("/api/dictionary", extractUser, requireUser, (req, res) => {
  const { word } = req.body;

  if (!word) {
    return res.status(400).json({ error: "Word is required" });
  }

  try {
    const entries = cedictMap[word] || [];

    const result = entries.map(entry => ({
      simplified: entry.simplified,
      traditional: entry.traditional,
      pinyin:
        /[\u4e00-\u9fff]/.test(entry.simplified)
          ? pinyin(entry.simplified, { toneType: "symbol", type: "array" }).join(" ")
          : "",
      definitions: entry.definitions
    }));

    res.json({ entries: result });
  } catch (error) {
    console.error("Dictionary lookup error:", error);
    res.status(500).json({ error: "Dictionary lookup failed" });
  }
});

app.post("/api/pinyin", extractUser, requireUser, (req, res) => {
  try {
    const { text } = req.body || {};
    if (!text) return res.status(400).json({ error: "Text is required" });
    const result = pinyin(text, { toneType: "symbol", type: "array" }).join(" ");
    res.json({ pinyin: result });
  } catch (error) {
    console.error("Pinyin route error:", error);
    res.status(500).json({ error: "Pinyin conversion failed" });
  }
});

function escapeXml(str) {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function buildSSMLWithMarks(text, words) {
  let result = "";
  let pos = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const idx = text.indexOf(word, pos);
    if (idx === -1) continue;
    result += escapeXml(text.slice(pos, idx));
    result += `<mark name="w${i}"/>` + escapeXml(word);
    pos = idx + word.length;
  }
  result += escapeXml(text.slice(pos));
  return `<speak>${result}</speak>`;
}

const proDecks = registerProDecks(app, supabaseAdmin, extractUser, requireUser, getUserPlan);
app.post("/api/tts", extractUser, requireUser, serveAudio);
app.post("/api/pro-decks/:token/:card/tts", extractUser, requireUser, proDecks.audio, proDecks.member, proDecks.sponsored, serveAudio);
async function serveAudio(req, res) {
  try {
    const { text, sourceLang, speakingRate, voiceName, words } = req.body;

    if (!text || !sourceLang) {
      return res.status(400).json({ error: "text and sourceLang are required" });
    }

    // Google TTS is billed — cap free accounts server-side.
    if (!req.sponsoredCard && !(await enforceFreeApiCap(req, res, "tts", FREE_DAILY_TTS_LIMIT))) return;

    const voiceMap = {
      zh: { languageCode: "cmn-CN", name: "cmn-CN-Wavenet-D" },
      en: { languageCode: "en-US", name: "en-US-Wavenet-D" },
      de: { languageCode: "de-DE", name: "de-DE-Wavenet-B" },
      es: { languageCode: "es-ES", name: "es-ES-Wavenet-B" },
      fr: { languageCode: "fr-FR", name: "fr-FR-Wavenet-B" },
      ja: { languageCode: "ja-JP", name: "ja-JP-Wavenet-B" },
      ru: { languageCode: "ru-RU", name: "ru-RU-Wavenet-A" },
      tr: { languageCode: "tr-TR", name: "tr-TR-Wavenet-A" }
    };

    const baseConfig = voiceMap[sourceLang] || voiceMap.en;
    const voiceConfig = voiceName
      ? { languageCode: baseConfig.languageCode, name: voiceName }
      : baseConfig;

    const useMarks = Array.isArray(words) && words.length > 0;
    const input = useMarks
      ? { ssml: buildSSMLWithMarks(text, words) }
      : { text };

    const [response] = await ttsClient.synthesizeSpeech({
      input,
      voice: voiceConfig,
      audioConfig: { audioEncoding: "MP3", speakingRate: speakingRate || 1.0 },
      ...(useMarks && { enableTimePointing: ["SSML_MARK"] })
    });

    if (!response.audioContent) {
      return res.status(500).json({ error: "No audio returned from TTS" });
    }

    res.json({
      audioBase64: response.audioContent.toString("base64"),
      mimeType: "audio/mpeg",
      timepoints: response.timepoints || []
    });
  } catch (error) {
    const code = error.code ?? error.status ?? "unknown";
    const detail = error.message ?? String(error);
    console.error(`[TTS] synthesizeSpeech failed — code: ${code} | message: ${detail}`);
    if (!googleCredentials) {
      console.error("[TTS] No credentials — GOOGLE_TTS_KEY_JSON missing or unparseable");
    }
    res.status(500).json({ error: "TTS generation failed", code, detail });
  }
}


app.post("/api/translate", extractUser, requireUser, async (req, res) => {
  try {
    const { sentence, sourceLang, targetLang } = req.body;

    if (!sentence) {
      return res.status(400).json({ error: "Sentence is required" });
    }

    // Reading a language "into" itself — people practising English
    // pronunciation pick en → en. Google rejects that pair ("Bad language
    // pair: en|en"), so every tap failed, and each failure still spent a free
    // account's daily allowance because the cap is charged first. The text
    // already is its own translation.
    const baseLang = (lang) => String(lang || "").toLowerCase().split(/[-_]/)[0];
    if (baseLang(sourceLang) && baseLang(sourceLang) === baseLang(targetLang)) {
      return res.json({ translation: sentence });
    }

    // Google Translate is billed — cap free accounts server-side.
    if (!(await enforceFreeApiCap(req, res, "translate", FREE_DAILY_TRANSLATE_LIMIT))) return;

    const translation = await translateText(sentence, sourceLang, targetLang);

    res.json({ translation });
  } catch (error) {
    console.error("Translation route error:", error);
    res.status(500).json({ error: "Translation failed" });
  }
});


/* -----------------------------
   STRIPE CHECKOUT
   Auth-gated. Ensures the user has a Stripe customer (stored on their
   profile), then creates a Checkout session for the requested plan.
   Body: { priceType: 'monthly' | 'annual' | 'lifetime' }.
   Monthly/annual are subscriptions; lifetime is a one-time payment.
   Returns { url } for the browser to redirect to.
----------------------------- */
app.post("/api/create-checkout-session", extractUser, requireUser, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(503).json({ error: "Billing is not configured.", code: "NOT_CONFIGURED" });
    }

    // Map the requested plan to its Stripe price + checkout mode.
    const PRICE_MAP = {
      monthly:  { price: process.env.STRIPE_PRICE_MONTHLY,  mode: "subscription" },
      annual:   { price: process.env.STRIPE_PRICE_ANNUAL,   mode: "subscription" },
      lifetime: { price: process.env.STRIPE_PRICE_LIFETIME, mode: "payment" }
    };

    const { priceType } = req.body || {};
    const selected = PRICE_MAP[priceType];
    if (!selected) {
      return res.status(400).json({ error: "Invalid or missing priceType.", code: "INVALID_PRICE_TYPE" });
    }
    if (!selected.price) {
      return res.status(503).json({ error: "Billing is not configured.", code: "NOT_CONFIGURED" });
    }

    const userId = req.user.id;
    const email = req.user.email;

    if (priceType === "lifetime") {
      const { lifetimeOfferEligible } = await getUserPlan(userId);
      if (!lifetimeOfferEligible) {
        return res.status(403).json({
          error: "The lifetime offer is not available for this account.",
          code: "LIFETIME_OFFER_UNAVAILABLE"
        });
      }
    }

    // Reuse the user's Stripe customer if we already have one; otherwise create
    // it and persist the id on the profile.
    const { data: profile, error: profileErr } = await supabaseAdmin
      .from("profiles")
      .select("stripe_customer_id")
      .eq("id", userId)
      .maybeSingle();
    if (profileErr) console.error("[Stripe] profile lookup error:", profileErr.message);

    let customerId = profile?.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email,
        metadata: { supabase_user_id: userId }
      });
      customerId = customer.id;
      const { error: updErr } = await supabaseAdmin
        .from("profiles")
        .update({ stripe_customer_id: customerId })
        .eq("id", userId);
      if (updErr) console.error("[Stripe] failed to store customer id:", updErr.message);
    }

    // Send the user back to the frontend they came from (fall back to prod).
    const origin = req.headers.origin || "https://magic-read.onrender.com";

    const session = await stripe.checkout.sessions.create({
      mode: selected.mode,
      customer: customerId,
      client_reference_id: userId,
      line_items: [{ price: selected.price, quantity: 1 }],
      success_url: `${origin}/?checkout=success`,
      cancel_url: `${origin}/?checkout=cancel`
    });

    res.json({ url: session.url });
  } catch (error) {
    console.error("[Stripe] create-checkout-session error:", error.message);
    res.status(500).json({ error: "Could not start checkout." });
  }
});

app.post("/api/create-billing-portal-session", extractUser, requireUser, async (req, res) => {
  try {
    if (!stripe) {
      return res.status(503).json({ error: "Billing is not configured.", code: "NOT_CONFIGURED" });
    }

    const { data: profile, error: profileErr } = await supabaseAdmin
      .from("profiles")
      .select("stripe_customer_id")
      .eq("id", req.user.id)
      .maybeSingle();

    if (profileErr) {
      console.error("[Stripe] portal profile lookup error:", profileErr.message);
      return res.status(500).json({ error: "Could not open subscription settings." });
    }
    if (!profile?.stripe_customer_id) {
      return res.status(404).json({
        error: "No paid subscription is connected to this account yet.",
        code: "NO_BILLING_CUSTOMER"
      });
    }

    const origin = req.headers.origin || "https://magic-read.onrender.com";
    const session = await stripe.billingPortal.sessions.create({
      customer: profile.stripe_customer_id,
      return_url: origin
    });

    res.json({ url: session.url });
  } catch (error) {
    console.error("[Stripe] create-billing-portal-session error:", error.message);
    res.status(500).json({ error: "Could not open subscription settings." });
  }
});

/* -----------------------------
   SUBSCRIPTION STATUS / UPGRADE / CANCEL
   In-app management so users see their tier + dates and can upgrade
   (monthly -> annual) or cancel without leaving the app. Stripe is the source
   of truth for tier/dates; T-Bank Pro is one-time/time-limited (no renewal).
----------------------------- */

// Return the user's most relevant Stripe subscription, or null. Prefers an
// active/trialing/past_due sub; otherwise the most recent one.
async function getActiveStripeSubscription(customerId) {
  if (!stripe || !customerId) return null;
  const { data: subs } = await stripe.subscriptions.list({
    customer: customerId,
    status: "all",
    limit: 10
  });
  if (!subs || !subs.length) return null;
  const live = subs.find((s) => ["active", "trialing", "past_due"].includes(s.status));
  return live || subs[0];
}

// Map a subscription's price id to our tier label.
function stripeTierFromSub(sub) {
  const priceId = sub?.items?.data?.[0]?.price?.id;
  if (priceId && priceId === process.env.STRIPE_PRICE_ANNUAL) return "annual";
  if (priceId && priceId === process.env.STRIPE_PRICE_MONTHLY) return "monthly";
  return null;
}

const toISO = (unixSeconds) =>
  unixSeconds ? new Date(unixSeconds * 1000).toISOString() : null;

app.get("/api/subscription-status", extractUser, requireUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const { plan, planEndsAt, planProvider, trialActive, isLifetimePro } = await getUserPlan(userId);
    const active = plan === "pro" || trialActive;

    const base = {
      active,
      provider: planProvider,
      tier: isLifetimePro ? "lifetime" : null,
      purchasedAt: null,
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      canUpgradeToAnnual: false,
      cancelable: false
    };

    if (plan !== "pro") {
      // Free or trial-only: nothing to manage.
      return res.json(base);
    }

    if (planProvider === "stripe") {
      const { data: profile } = await supabaseAdmin
        .from("profiles")
        .select("stripe_customer_id")
        .eq("id", userId)
        .maybeSingle();
      const sub = await getActiveStripeSubscription(profile?.stripe_customer_id);
      if (sub) {
        const tier = stripeTierFromSub(sub);
        return res.json({
          ...base,
          tier,
          purchasedAt: toISO(sub.start_date || sub.created),
          currentPeriodEnd: toISO(sub.current_period_end),
          cancelAtPeriodEnd: !!sub.cancel_at_period_end,
          canUpgradeToAnnual: tier === "monthly" && !sub.cancel_at_period_end,
          cancelable: !sub.cancel_at_period_end
        });
      }
      // Pro via Stripe but no subscription = one-time lifetime purchase.
      return res.json({ ...base, tier: "lifetime" });
    }

    if (planProvider === "tbank") {
      const { data: payment } = await supabaseAdmin
        .from("tbank_payments")
        .select("plan_code, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const tier = payment?.plan_code || null;
      return res.json({
        ...base,
        tier,
        purchasedAt: payment?.created_at || null,
        currentPeriodEnd: planEndsAt,
        canUpgradeToAnnual: tier !== "annual"
      });
    }

    if (planProvider === "google_play") {
      const { data: purchase } = await supabaseAdmin
        .from("google_play_purchases")
        .select("tier, created_at, expires_at, subscription_state")
        .eq("user_id", userId)
        .order("expires_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      return res.json({
        ...base,
        provider: "google_play",
        tier: purchase?.tier || null,
        purchasedAt: purchase?.created_at || null,
        currentPeriodEnd: purchase?.expires_at || planEndsAt,
        cancelable: false
      });
    }

    if (planProvider === "apple") {
      const { data: purchase } = await supabaseAdmin
        .from("apple_purchases")
        .select("tier, created_at, expires_at, status")
        .eq("user_id", userId)
        .order("expires_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      return res.json({
        ...base,
        provider: "apple",
        tier: purchase?.tier || null,
        purchasedAt: purchase?.created_at || null,
        currentPeriodEnd: purchase?.expires_at || planEndsAt,
        // Only Apple can cancel an App Store subscription — the app deep-links
        // to StoreKit's Manage Subscriptions sheet instead of cancelling here.
        cancelable: false
      });
    }

    // Pro with no provider = directly granted (comp/manual). Treat it as lifetime access.
    return res.json({ ...base, tier: isLifetimePro ? "lifetime" : null });
  } catch (error) {
    console.error("[Stripe] subscription-status error:", error.message);
    res.status(500).json({ error: "Could not load subscription status." });
  }
});

app.post("/api/upgrade-to-annual", extractUser, requireUser, async (req, res) => {
  try {
    if (!stripe) return res.status(503).json({ error: "Billing is not configured.", code: "NOT_CONFIGURED" });
    if (!process.env.STRIPE_PRICE_ANNUAL) {
      return res.status(503).json({ error: "Annual plan is not configured.", code: "NOT_CONFIGURED" });
    }
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("stripe_customer_id")
      .eq("id", req.user.id)
      .maybeSingle();
    const sub = await getActiveStripeSubscription(profile?.stripe_customer_id);
    if (!sub) return res.status(404).json({ error: "No active Stripe subscription to upgrade.", code: "NO_SUBSCRIPTION" });
    if (stripeTierFromSub(sub) === "annual") {
      return res.status(400).json({ error: "You're already on the annual plan.", code: "ALREADY_ANNUAL" });
    }
    const itemId = sub.items.data[0].id;
    await stripe.subscriptions.update(sub.id, {
      items: [{ id: itemId, price: process.env.STRIPE_PRICE_ANNUAL }],
      proration_behavior: "create_prorations"
    });
    res.json({ ok: true });
  } catch (error) {
    console.error("[Stripe] upgrade-to-annual error:", error.message);
    res.status(500).json({ error: "Could not upgrade your plan." });
  }
});

app.post("/api/cancel-subscription", extractUser, requireUser, async (req, res) => {
  try {
    if (!stripe) return res.status(503).json({ error: "Billing is not configured.", code: "NOT_CONFIGURED" });
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("stripe_customer_id")
      .eq("id", req.user.id)
      .maybeSingle();
    const sub = await getActiveStripeSubscription(profile?.stripe_customer_id);
    if (!sub) return res.status(404).json({ error: "No active Stripe subscription to cancel.", code: "NO_SUBSCRIPTION" });
    const updated = await stripe.subscriptions.update(sub.id, { cancel_at_period_end: true });
    res.json({ ok: true, endsAt: toISO(updated.current_period_end) });
  } catch (error) {
    console.error("[Stripe] cancel-subscription error:", error.message);
    res.status(500).json({ error: "Could not cancel your subscription." });
  }
});

app.post("/api/resume-subscription", extractUser, requireUser, async (req, res) => {
  try {
    if (!stripe) return res.status(503).json({ error: "Billing is not configured.", code: "NOT_CONFIGURED" });
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("stripe_customer_id")
      .eq("id", req.user.id)
      .maybeSingle();
    const sub = await getActiveStripeSubscription(profile?.stripe_customer_id);
    if (!sub) return res.status(404).json({ error: "No subscription to resume.", code: "NO_SUBSCRIPTION" });
    const updated = await stripe.subscriptions.update(sub.id, { cancel_at_period_end: false });
    res.json({ ok: true, renewsAt: toISO(updated.current_period_end) });
  } catch (error) {
    console.error("[Stripe] resume-subscription error:", error.message);
    res.status(500).json({ error: "Could not resume your subscription." });
  }
});

/* -----------------------------
   GOOGLE PLAY BILLING
   Android app purchases are verified server-side against Google Play, then
   mapped onto the same profiles.plan / plan_provider / plan_ends_at entitlement
   that Stripe and T-Bank already use.
----------------------------- */
app.post("/api/google-play/verify-purchase", extractUser, requireUser, async (req, res) => {
  try {
    if (!isGooglePlayReady()) {
      return res.status(503).json({
        error: "Google Play Billing is not configured.",
        code: "NOT_CONFIGURED"
      });
    }

    const { productId, purchaseToken, packageName, orderId } = req.body || {};
    const tier = GOOGLE_PLAY_PRODUCT_TO_TIER[productId];
    if (!tier || !purchaseToken) {
      return res.status(400).json({
        error: "Invalid Google Play purchase.",
        code: "INVALID_PURCHASE"
      });
    }

    const expectedPackage = GOOGLE_PLAY_PACKAGE_NAME;
    if (packageName && packageName !== expectedPackage) {
      return res.status(400).json({
        error: "Purchase package does not match this app.",
        code: "PACKAGE_MISMATCH"
      });
    }

    const androidpublisher = getGooglePlayPublisher();
    const { data: sub } = await androidpublisher.purchases.subscriptionsv2.get({
      packageName: expectedPackage,
      token: purchaseToken
    });

    const lineItem = (sub.lineItems || []).find((item) => item.productId === productId) ||
      sub.lineItems?.[0];
    const expiryTime = lineItem?.expiryTime || null;
    const subscriptionState = sub.subscriptionState || "";
    const activeStates = new Set([
      "SUBSCRIPTION_STATE_ACTIVE",
      "SUBSCRIPTION_STATE_IN_GRACE_PERIOD"
    ]);
    const active = activeStates.has(subscriptionState) &&
      !!expiryTime &&
      new Date(expiryTime) > new Date();

    if (!active) {
      return res.status(402).json({
        error: "Google Play subscription is not active.",
        code: "SUBSCRIPTION_INACTIVE",
        subscriptionState
      });
    }

    const userId = req.user.id;
    const purchaseRow = {
      purchase_token: purchaseToken,
      user_id: userId,
      product_id: productId,
      order_id: orderId || sub.latestOrderId || null,
      package_name: expectedPackage,
      tier,
      subscription_state: subscriptionState,
      expires_at: expiryTime,
      raw: sub
    };

    const { error: purchaseError } = await supabaseAdmin
      .from("google_play_purchases")
      .upsert(purchaseRow, { onConflict: "purchase_token" });
    if (purchaseError) {
      console.error("[Google Play] purchase upsert error:", purchaseError.message);
    }

    const { error: profileError } = await supabaseAdmin
      .from("profiles")
      .update({
        plan: "pro",
        plan_provider: "google_play",
        plan_ends_at: expiryTime
      })
      .eq("id", userId);
    if (profileError) throw profileError;

    res.json({
      ok: true,
      provider: "google_play",
      tier,
      currentPeriodEnd: expiryTime
    });
  } catch (error) {
    console.error("[Google Play] verify-purchase error:", error.message);
    res.status(500).json({ error: "Could not verify Google Play purchase." });
  }
});

/* -----------------------------
   APPLE IN-APP PURCHASE
   iOS StoreKit purchases are verified server-side against the App Store Server
   API, then mapped onto the same profiles.plan / plan_provider / plan_ends_at
   entitlement that Stripe, Google Play, and T-Bank already use.
----------------------------- */
app.post("/api/apple/verify-purchase", extractUser, requireUser, async (req, res) => {
  try {
    if (!isAppleIapReady()) {
      return res.status(503).json({
        error: "Apple in-app purchases are not configured.",
        code: "NOT_CONFIGURED"
      });
    }

    const { transactionId, productId } = req.body || {};
    if (!transactionId) {
      return res.status(400).json({
        error: "Missing Apple transaction id.",
        code: "INVALID_PURCHASE"
      });
    }

    const result = await verifyAppleTransaction(transactionId, productId || null);
    if (!result.tier) {
      return res.status(400).json({
        error: "Unknown Apple product.",
        code: "UNKNOWN_PRODUCT"
      });
    }
    if (!result.active) {
      return res.status(402).json({
        error: "Apple subscription is not active.",
        code: "SUBSCRIPTION_INACTIVE",
        status: result.status
      });
    }

    const userId = req.user.id;
    const { error: purchaseError } = await supabaseAdmin
      .from("apple_purchases")
      .upsert({
        original_transaction_id: result.originalTransactionId,
        user_id: userId,
        product_id: result.productId,
        tier: result.tier,
        environment: result.environment,
        status: String(result.status),
        expires_at: result.expiresDate,
        raw: result.raw
      }, { onConflict: "original_transaction_id" });
    if (purchaseError) {
      console.error("[Apple] purchase upsert error:", purchaseError.message);
    }

    const { error: profileError } = await supabaseAdmin
      .from("profiles")
      .update({
        plan: "pro",
        plan_provider: "apple",
        plan_ends_at: result.expiresDate
      })
      .eq("id", userId);
    if (profileError) throw profileError;

    res.json({
      ok: true,
      provider: "apple",
      tier: result.tier,
      currentPeriodEnd: result.expiresDate
    });
  } catch (error) {
    console.error("[Apple] verify-purchase error:", error.message);
    res.status(500).json({ error: "Could not verify Apple purchase." });
  }
});

/* -----------------------------
   T-BANK: RUSSIAN CARDS + SBP
   Creates a hosted payment and grants time-limited Pro access only after a
   signed CONFIRMED notification. Amounts are in kopecks.
----------------------------- */
app.post("/api/tbank/create-payment", extractUser, requireUser, async (req, res) => {
  try {
    if (!(await isTbankReady())) {
      return res.status(503).json({
        error: "T-Bank payments are not ready. Complete the Supabase migration first.",
        code: "NOT_CONFIGURED"
      });
    }

    const { plan: planName } = req.body || {};
    const plan = TBANK_PLANS[planName];
    if (!plan) {
      return res.status(400).json({ error: "Invalid T-Bank plan.", code: "INVALID_PLAN" });
    }

    const orderId = createTbankOrderId(req.user.id, planName);
    const payload = {
      TerminalKey: TBANK_TERMINAL_KEY,
      Amount: plan.amount,
      OrderId: orderId,
      Description: plan.description,
      CustomerKey: req.user.id,
      PayType: "O",
      Language: "ru",
      NotificationURL: TBANK_NOTIFICATION_URL,
      SuccessURL: `${TBANK_RETURN_URL}/?tbank=success`,
      FailURL: `${TBANK_RETURN_URL}/?tbank=failed`,
      DATA: { Email: req.user.email || "" }
    };
    payload.Token = createTbankToken(payload, TBANK_PASSWORD);

    const response = await fetch(`${TBANK_API_URL}/Init`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json();

    if (!response.ok || data.Success !== true || !data.PaymentURL) {
      console.error("[T-Bank] Init failed:", data.ErrorCode, data.Message, data.Details);
      return res.status(502).json({
        error: data.Message || data.Details || "Could not start T-Bank payment.",
        code: "TBANK_INIT_FAILED"
      });
    }

    res.json({ url: data.PaymentURL, paymentId: data.PaymentId, orderId });
  } catch (error) {
    console.error("[T-Bank] create-payment error:", error.message);
    res.status(502).json({ error: "Could not start T-Bank payment." });
  }
});

app.post("/api/tbank/notification", async (req, res) => {
  const payload = req.body || {};

  if (!TBANK_TERMINAL_KEY || !TBANK_PASSWORD) {
    return res.status(503).send("T-Bank is not configured");
  }
  if (String(payload.TerminalKey || "") !== TBANK_TERMINAL_KEY ||
      !verifyTbankToken(payload, TBANK_PASSWORD)) {
    console.warn("[T-Bank] Rejected notification with invalid token.");
    return res.status(403).send("INVALID TOKEN");
  }

  if (String(payload.Status || "").toUpperCase() !== "CONFIRMED") {
    return res.type("text/plain").send("OK");
  }

  const order = parseTbankOrderId(payload.OrderId);
  const amount = Number(payload.Amount);
  if (!order || amount !== order.plan.amount || !payload.PaymentId) {
    console.warn("[T-Bank] Rejected notification with invalid order or amount.");
    return res.status(400).send("INVALID ORDER");
  }

  const { error } = await supabaseAdmin.rpc("apply_tbank_payment", {
    p_user_id: order.userId,
    p_payment_id: String(payload.PaymentId),
    p_order_id: String(payload.OrderId),
    p_plan_code: order.planName,
    p_amount: amount
  });
  if (error) {
    console.error("[T-Bank] apply payment error:", error.message);
    return res.status(500).send("RETRY");
  }

  return res.type("text/plain").send("OK");
});


/* -----------------------------
   PLAN & QUOTAS
   All quota endpoints use getUserPlan() so welcome-week trial users get
   pro-level (unlimited) access. Guests never reach these (requireUser).
----------------------------- */

// Read-only snapshot the frontend uses to render limits/counters in one call.
app.get("/api/my-plan", extractUser, requireUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      accountCreatedAt,
      plan,
      planEndsAt,
      planProvider,
      isPaidPro,
      isLifetimePro,
      trialEndsAt,
      trialActive,
      effectivePlan,
      lifetimeOfferEligible
    } = await getUserPlan(userId);
    const day = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)

    const [textRes, pronRes, statsRes, videoRes] = await Promise.all([
      supabaseAdmin.from("text_processing_usage").select("count").eq("user_id", userId).eq("day", day).maybeSingle(),
      effectivePlan === "free"
        ? supabaseAdmin.from("free_media_usage").select("count:checks").eq("user_id",userId).eq("speech_day",day).maybeSingle()
        : supabaseAdmin.from("pronunciation_usage").select("count").eq("user_id", userId).eq("day", day).maybeSingle(),
      supabaseAdmin.from("user_stats").select("words_read,words_spoken,words_practiced,current_streak,last_active_date").eq("user_id", userId).maybeSingle(),
      supabaseAdmin.from("video_usage").select("opens").eq("user_id", userId).maybeSingle()
    ]);

    const stats = statsRes.data || {};
    const tbankAvailable = await isTbankReady();
    res.json({
      plan,
      effectivePlan,
      planEndsAt,
      planProvider,
      isPaidPro,
      isLifetimePro,
      trialEndsAt,
      trialActive,
      lifetimeOfferEligible,
      tbankAvailable,
      accountCreatedAt,
      textUsedToday: textRes.data?.count || 0,
      pronouncedToday: pronRes.data?.count || 0,
      videosOpened: videoRes.data?.opens || 0,
      wordsRead: stats.words_read || 0,
      wordsSpoken: stats.words_spoken || 0,
      wordsPracticed: stats.words_practiced || 0,
      // The stored streak only resets on the user's next activity, so the app
      // compares lastActiveDate with its local day and shows a lapsed streak as 0.
      currentStreak: stats.current_streak || 0,
      lastActiveDate: stats.last_active_date || null,
      limits: {
        textPerDay: FREE_DAILY_TEXT_LIMIT,
        pronunciationPerDay: FREE_DAILY_PRONUNCIATION_LIMIT,
        savedTexts: FREE_MAX_SAVED_TEXTS,
        decks: FREE_MAX_DECKS,
        cards: FREE_MAX_CARDS,
        videosPerTrial: FREE_VIDEO_TRIAL_LIMIT, videosPerWeek: 1
      }
    });
  } catch (error) {
    console.error("[Plan] my-plan error:", error.message);
    res.status(500).json({ error: "Could not load plan." });
  }
});

let recordActivityRpcMode = "typed";

// Records activity counters (words read/spoken/practiced) and updates the
// daily streak. Fire-and-forget from the frontend — always returns 200 so
// a stats failure never blocks the user.
app.post("/api/record-activity", extractUser, requireUser, async (req, res) => {
  const { type, count, day } = req.body || {};
  const validTypes = ["words_read", "words_spoken", "words_practiced"];
  if (!validTypes.includes(type) || !Number.isInteger(count) || count < 1) {
    return res.status(400).json({ error: "Invalid type or count." });
  }
  try {
    const userId = req.user.id;
    // The user's local day when the app sends one (within ±1 day of UTC), else
    // the UTC date — older app builds don't send it.
    const today = resolveActivityDay(day);
    const activity = { userId, type, count, today };
    let { error } = await supabaseAdmin.rpc(
      "record_activity",
      getActivityRpcArgs(recordActivityRpcMode, activity)
    );

    if (error && recordActivityRpcMode === "typed" &&
        (error.code === "PGRST202" || error.message?.includes("Could not find the function"))) {
      const fallback = await supabaseAdmin.rpc(
        "record_activity",
        getActivityRpcArgs("legacy", activity)
      );
      error = fallback.error;
      if (!error) {
        recordActivityRpcMode = "legacy";
        console.log("[Stats] Using legacy record_activity RPC signature.");
      }
    }

    if (error) console.error("[Stats] record_activity error:", error.message);
  } catch (err) {
    console.error("[Stats] record-activity exception:", err.message);
  }
  res.json({ ok: true });
});

/* -----------------------------
   VIDEO CAPTIONS
   Fetches captions via Supadata (existing tracks only — AI generation disabled),
   enriches with pinyin (Chinese) + translation, caches in public.video_captions.
   Auth required; returns { captions, source, cached }, { needsGeneration: true },
   or { error, code: "CAPTION_SERVICE_ERROR" } on provider outage.
----------------------------- */

// Translate caption lines and add reading aids (zh pinyin / ja romaji tokens).
// Used both for fresh transcripts and to heal cached rows that were stored
// while translation was failing.
async function enrichCaptionLines(rawLines, actualLang, targetLang) {
  const isZh = actualLang === "zh" || actualLang.startsWith("zh-");
  const isJa = actualLang === "ja" || actualLang.startsWith("ja-");

  let translations = rawLines.map(() => "");
  // Same-language "translation" (e.g. tr → tr after a transcript-language
  // fallback) is a paid no-op — skip it and leave translations empty.
  const sameLang = String(actualLang).slice(0, 2).toLowerCase() === String(targetLang).slice(0, 2).toLowerCase();
  if (!sameLang) {
    try {
      // Chunked translation of long transcripts takes several requests — allow 25s.
      translations = await Promise.race([
        translateBatch(rawLines.map(l => l.text), actualLang, targetLang),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Caption translation timed out")), 25000))
      ]);
    } catch (err) {
      console.error("[Captions] translation error:", err.message);
    }
  }

  return rawLines.map((line, i) => {
    const out = {
      start:       line.start,
      dur:         line.dur,
      text:        line.text,
      translation: translations[i] ?? ""
    };
    if (isZh) {
      out.pinyin = line.pinyin || pinyin(line.text, { toneType: "symbol", type: "array" }).join(" ");
      out.tokens = line.tokens?.length ? line.tokens : segmentChineseText(line.text);
    } else if (isJa) {
      out.tokens = line.tokens?.length ? line.tokens : segmentJapaneseText(line.text);
      out.pinyin = line.pinyin || out.tokens.map(t => t.pinyin).filter(Boolean).join(" ");
    }
    return out;
  });
}

async function claimFreeMedia(uid, video = null) {
  const { data, error } = await supabaseAdmin.rpc("claim_free_media", { uid, video });
  if (error) throw error;
  return data === true;
}

async function allowWeeklyVideo(userId, videoId, res) {
  if (typeof videoId !== "string" || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    res.status(400).json({ error: "Invalid videoId" });
    return false;
  }
  if (await claimFreeMedia(userId, videoId)) return true;
  res.status(429).json({ code: "VIDEO_QUOTA_EXCEEDED", limit: 1, error: "One distinct video per week" });
  return false;
}

app.get("/api/video-captions", extractUser, requireUser, async (req, res) => {
  const { videoId, lang, targetLang = "en" } = req.query;

  if (!videoId || !lang) {
    return res.status(400).json({ error: "videoId and lang are required" });
  }
  // YouTube video IDs are exactly 11 chars from [A-Za-z0-9_-]
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).json({ error: "Invalid videoId" });
  }

  // Entitlement backstop — the app calls /api/check-video-quota first (which
  // increments the trial counter), but captions burn Supadata credits, so the
  // route itself must also refuse non-entitled accounts. `>` not `>=`: the
  // quota check has already counted this open for trial users.
  try {
    const { plan, trialActive } = await getUserPlan(req.user.id);
    if (plan !== "pro" && !trialActive) {
      if (!await allowWeeklyVideo(req.user.id, videoId, res)) return;
    } else if (trialActive) {
      const { data: usageRow } = await supabaseAdmin
        .from("video_usage")
        .select("opens")
        .eq("user_id", req.user.id)
        .maybeSingle();
      if ((usageRow?.opens || 0) > FREE_VIDEO_TRIAL_LIMIT) {
        return res.status(403).json({ error: "You've used your trial videos. Go Pro to keep learning from any video.", code: "VIDEO_QUOTA_EXCEEDED" });
      }
    }
  } catch (entitlementErr) {
    console.error("[Captions] entitlement check error:", entitlementErr.message);
    return res.status(503).json({error:"Video quota unavailable"});
  }

  try {
    // 1. Positive + negative cache lookups in parallel (both bypass RLS via service-role client).
    //    Positive: exact (video_id, lang) row with enriched captions.
    //    Negative: sentinel row (lang "__none__") written when a video yields no usable captions
    //              anywhere; checked_at stored inside captions JSON for a TTL-based expiry.
    const NEG_LANG   = "__none__";
    const NEG_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

    const [{ data: cached }, { data: sentinel }] = await Promise.all([
      supabaseAdmin.from("video_captions").select("captions, source").eq("video_id", videoId).eq("lang", lang).maybeSingle(),
      supabaseAdmin.from("video_captions").select("captions").eq("video_id", videoId).eq("lang", NEG_LANG).maybeSingle()
    ]);

    if (cached) {
      const caps = Array.isArray(cached.captions) ? cached.captions : [];
      // Stale rows: no translations at all, or "translations" identical to the
      // source text (cached back when the target language was wrong).
      const missingTranslations =
        caps.length > 0 && caps.every(c => !c.translation || c.translation === c.text);
      if (!missingTranslations) {
        return res.json({ captions: cached.captions, source: cached.source, cached: true });
      }
      // Heal stale rows cached while translation was broken (e.g. the >128
      // segment limit) — re-enrich from the cached lines, no Supadata credit.
      const healed = await enrichCaptionLines(caps, lang, targetLang);
      supabaseAdmin
        .from("video_captions")
        .upsert({ video_id: videoId, lang, source: cached.source, captions: healed })
        .then(({ error }) => { if (error) console.error("[Captions] heal write:", error.message); });
      return res.json({ captions: healed, source: cached.source, cached: true });
    }

    if (sentinel?.captions?.no_captions) {
      const ageMs = Date.now() - new Date(sentinel.captions.checked_at).getTime();
      if (ageMs < NEG_TTL_MS) {
        return res.json({ needsGeneration: true });
      }
      // Sentinel expired — fall through to Supadata so a video that gained captions can recover
    }

    // 2. Fetch existing captions from Supadata (AI generation disabled via mode=native).
    //    Try the user's learning language first; if unavailable, fall back to the video's default.
    let transcript;
    try {
      transcript = await fetchTranscript(videoId, lang, 12000);
      if (!transcript) transcript = await fetchTranscript(videoId, null, 12000);
    } catch (err) {
      console.error("[Captions] provider error:", err.message);
      return res.status(503).json({
        error: "Captions are temporarily unavailable. Please try again later.",
        code: "CAPTION_SERVICE_ERROR",
        detail: err.message   // temporary — remove once root cause confirmed
      });
    }

    if (!transcript) {
      // Write negative cache sentinel so this video doesn't keep burning Supadata credits.
      // Expires after NEG_TTL_MS — if captions are added later the sentinel will be overwritten.
      supabaseAdmin
        .from("video_captions")
        .upsert({
          video_id: videoId,
          lang:     NEG_LANG,
          source:   "no_captions",
          captions: { no_captions: true, checked_at: new Date().toISOString() }
        })
        .then(({ error }) => { if (error) console.error("[Captions] negative cache write:", error.message); });
      return res.json({ needsGeneration: true });
    }

    const { lines: rawLines, language: actualLang } = transcript;

    // 3. Enrich: batch-translate all lines; add pinyin + tokens for Chinese,
    //    romaji + tokens for Japanese
    const enriched = await enrichCaptionLines(rawLines, actualLang, targetLang);

    // 4. Cache under the actual language returned by the provider (fire-and-forget).
    //    Also cache under the requested lang when we fell back, so repeated requests for the
    //    same video+requestedLang hit the cache instead of burning another Supadata credit.
    supabaseAdmin
      .from("video_captions")
      .upsert({ video_id: videoId, lang: actualLang, source: "supadata", captions: enriched })
      .then(({ error }) => { if (error) console.error("[Captions] cache write:", error.message); });

    if (actualLang !== lang) {
      supabaseAdmin
        .from("video_captions")
        .upsert({ video_id: videoId, lang, source: "supadata", captions: enriched })
        .then(({ error }) => { if (error) console.error("[Captions] cache write:", error.message); });
    }

    return res.json({ captions: enriched, source: "supadata", cached: false });

  } catch (err) {
    console.error("[Captions] error:", err.message);
    res.status(500).json({ error: "Could not fetch captions." });
  }
});

// One counter row per user per UTC day. Free users may open
// FREE_DAILY_TEXT_LIMIT distinct texts a day; reopening a text already opened
// today (same textKey, a hash the app sends) doesn't count again. Pro and
// trial opens are recorded too, never limited.
app.post("/api/check-text-quota", extractUser, requireUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const { effectivePlan } = await getUserPlan(userId);
    const day = new Date().toISOString().slice(0, 10);

    const { data: usageRow, error: usageErr } = await supabaseAdmin
      .from("text_processing_usage")
      .select("count, text_keys")
      .eq("user_id", userId)
      .eq("day", day)
      .maybeSingle();
    if (usageErr) {
      // Fail open, as before: a storage problem must not lock everyone out.
      console.error("[Quota] text usage lookup error:", usageErr.message);
      return res.json({ allowed: true, limit: FREE_DAILY_TEXT_LIMIT });
    }

    const decision = decideTextOpen({
      // A joined student's assignment text doesn't use up their free text.
      isPro: effectivePlan === "pro" || (await isJoinedAssignment(req.body?.assignment, userId)),
      used: usageRow?.count || 0,
      openedKeys: usageRow?.text_keys || [],
      textKey: normalizeTextKey(req.body?.textKey),
      limit: FREE_DAILY_TEXT_LIMIT
    });

    if (!decision.allowed) {
      return res.status(429).json({
        error: `The free plan includes ${FREE_DAILY_TEXT_LIMIT} texts a day. Upgrade to Pro for unlimited texts.`,
        code: "TEXT_QUOTA_EXCEEDED",
        used: decision.used,
        limit: FREE_DAILY_TEXT_LIMIT
      });
    }

    if (decision.record) {
      const { error: saveErr } = await supabaseAdmin
        .from("text_processing_usage")
        .upsert(
          { user_id: userId, day, count: decision.used, text_keys: decision.openedKeys },
          { onConflict: "user_id,day" }
        );
      if (saveErr) console.error("[Quota] text usage save error:", saveErr.message);
    }

    res.json({ allowed: true, used: decision.used, limit: FREE_DAILY_TEXT_LIMIT });
  } catch (error) {
    console.error("[Quota] text quota error:", error.message);
    res.status(500).json({ error: "Quota check failed." });
  }
});

// Free gets one distinct video per UTC week, trial keeps its lifetime counter.
app.post("/api/check-video-quota", extractUser, requireUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const { plan, trialActive } = await getUserPlan(userId);

    // Paid Pro — always allowed; opens are still counted (record-only).
    if (plan === "pro") {
      const { data: proRow } = await supabaseAdmin
        .from("video_usage")
        .select("opens")
        .eq("user_id", userId)
        .maybeSingle();
      const { error: proIncErr } = await supabaseAdmin
        .from("video_usage")
        .upsert({ user_id: userId, opens: (proRow?.opens || 0) + 1 }, { onConflict: "user_id" });
      if (proIncErr) console.error("[VideoQuota] increment error:", proIncErr.message);
      return res.json({ allowed: true });
    }

    if (!trialActive) {
      // Older clients send no ID. The captions endpoint enforces the same quota.
      if (req.body?.videoId != null && !await allowWeeklyVideo(userId, req.body.videoId, res)) return;
      return res.json({ allowed: true, limit: 1 });
    }

    // Active trial — check lifetime counter.
    const { data: usageRow, error: usageErr } = await supabaseAdmin
      .from("video_usage")
      .select("opens")
      .eq("user_id", userId)
      .maybeSingle();
    if (usageErr) console.error("[VideoQuota] lookup error:", usageErr.message);

    const used = usageRow?.opens || 0;
    if (used >= FREE_VIDEO_TRIAL_LIMIT) {
      return res.status(429).json({
        error: `You've used your ${FREE_VIDEO_TRIAL_LIMIT} trial videos. Go Pro to keep learning from any video.`,
        code: "VIDEO_QUOTA_EXCEEDED",
        used,
        limit: FREE_VIDEO_TRIAL_LIMIT
      });
    }

    // Increment counter.
    const { error: incErr } = await supabaseAdmin
      .from("video_usage")
      .upsert({ user_id: userId, opens: used + 1 }, { onConflict: "user_id" });
    if (incErr) console.error("[VideoQuota] increment error:", incErr.message);

    res.json({ allowed: true, used: used + 1, limit: FREE_VIDEO_TRIAL_LIMIT });
  } catch (error) {
    console.error("[VideoQuota] error:", error.message);
    res.status(500).json({ error: "Quota check failed." });
  }
});

// Checked before inserting into saved_texts. Does not mutate anything.
app.post("/api/check-save-text-quota", extractUser, requireUser, async (req, res) => {
  try {
    const userId = req.user.id;
    const { effectivePlan } = await getUserPlan(userId);
    if (effectivePlan === "pro") return res.json({ allowed: true });

    const { count, error } = await supabaseAdmin
      .from("saved_texts")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId);
    if (error) console.error("[Quota] saved_texts count error:", error.message);

    const used = count || 0;
    if (used >= FREE_MAX_SAVED_TEXTS) {
      return res.status(429).json({
        error: `Saved text limit reached.`,
        code: "SAVE_TEXT_QUOTA_EXCEEDED",
        used,
        limit: FREE_MAX_SAVED_TEXTS
      });
    }
    res.json({ allowed: true, used, limit: FREE_MAX_SAVED_TEXTS });
  } catch (error) {
    console.error("[Quota] save-text quota error:", error.message);
    res.status(500).json({ error: "Quota check failed." });
  }
});

// Checked before creating a deck (intent: 'new-deck') or adding a card
// (intent: 'add-card'). With no intent it checks both. Does not mutate.
app.post("/api/check-deck-quota", extractUser, requireUser, async (req, res) => {
  try {
    const userId = req.user.id;
    if (await isProCached(userId)) return res.json({ allowed: true });

    const intent = req.body?.intent; // 'new-deck' | 'add-card' | undefined

    // A student keeps words saved from a text their teacher set, even on the
    // free plan. The database trigger applies the same function, so the two
    // can't disagree; if 16-assignment-cards.sql hasn't run yet the call fails
    // and the card is refused exactly as before.
    if (intent === "add-card" && typeof req.body?.word === "string") {
      const { data: viaAssignment, error: ruleErr } = await supabaseAdmin.rpc("assignment_allows_card", {
        p_user_id: userId,
        p_word: req.body.word
      });
      if (ruleErr) console.error("[Quota] assignment card rule error:", ruleErr.message);
      if (viaAssignment === true) return res.json({ allowed: true, viaAssignment: true });
    }

    const { count: deckCount, error: deckErr } = await supabaseAdmin
      .from("flashcard_decks")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId);
    if (deckErr) console.error("[Quota] decks count error:", deckErr.message);

    if (intent !== "add-card" && (deckCount || 0) >= FREE_MAX_DECKS) {
      return res.status(429).json({
        error: `Deck limit reached.`,
        code: "DECK_QUOTA_EXCEEDED",
        used: deckCount || 0,
        limit: FREE_MAX_DECKS
      });
    }

    if (intent !== "new-deck") {
      const { count: cardCount, error: cardErr } = await supabaseAdmin
        .from("flashcards")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId);
      if (cardErr) console.error("[Quota] cards count error:", cardErr.message);

      if ((cardCount || 0) >= FREE_MAX_CARDS) {
        return res.status(429).json({
          error: `Card limit reached.`,
          code: "CARD_QUOTA_EXCEEDED",
          used: cardCount || 0,
          limit: FREE_MAX_CARDS
        });
      }
    }

    res.json({
      allowed: true,
      decks: deckCount || 0,
      deckLimit: FREE_MAX_DECKS,
      cardLimit: FREE_MAX_CARDS
    });
  } catch (error) {
    console.error("[Quota] deck quota error:", error.message);
    res.status(500).json({ error: "Quota check failed." });
  }
});


/* -----------------------------
   PRONUNCIATION ASSESSMENT (Azure)
   Mints a short-lived Azure token. This endpoint is the metering point:
   one token = one pronunciation check. Free signed-in users are quota-limited
   here; pro users are unlimited. The Azure key never reaches the browser.
----------------------------- */
// Today's issued speech tokens for one user. Read-only: the counter itself is
// incremented after the entitlement checks pass.
async function pronunciationUsedToday(userId) {
  const { data, error } = await supabaseAdmin
    .from("pronunciation_usage")
    .select("count")
    .eq("user_id", userId)
    .eq("day", new Date().toISOString().slice(0, 10))
    .maybeSingle();
  if (error) {
    console.error("[Speech] usage lookup error:", error.message);
    return 0; // never block practice because the counter was unreadable
  }
  return data?.count || 0;
}

app.post("/api/speech-token", extractUser, requireUser, serveSpeech);
app.post("/api/pro-decks/:token/:card/speech-token", extractUser, requireUser, proDecks.speech, proDecks.member, proDecks.sponsored, serveSpeech);
async function serveSpeech(req, res) {
  try {
    if (!AZURE_SPEECH_KEY || !AZURE_SPEECH_REGION) {
      return res.status(503).json({
        error: "Pronunciation service is not configured.",
        code: "NOT_CONFIGURED"
      });
    }

    const userId = req.user.id;

    // Entitlement via the centralized resolver: paid pro OR active trial → pro.
    const { effectivePlan, plan, trialActive } = await getUserPlan(userId);
    const isPro = effectivePlan === "pro";

    // Trial users account for most of what Azure bills us for, and Azure
    // charges by the second it listens. A typical speaking day is about 14
    // checks and the busiest tenth reach 80+, and at 100 this stopped keen
    // new learners mid-practice on day one. It's here to stop a runaway day,
    // not to ration the trial, so it sits well above real practice.
    if (isPro && plan !== "pro" && trialActive) {
      const used = await pronunciationUsedToday(userId);
      if (used >= TRIAL_DAILY_PRONUNCIATION_LIMIT) {
        return res.status(429).json({
          error: "You've reached today's speaking practice limit for the free trial. Subscribe for unlimited practice.",
          code: "QUOTA_EXCEEDED",
          // Lets the app explain this is the trial's daily limit, which resets;
          // older builds ignore it and show the general upgrade screen.
          reason: "TRIAL_DAILY_LIMIT",
          used,
          limit: TRIAL_DAILY_PRONUNCIATION_LIMIT
        });
      }
    }

    const assignmentToken = typeof req.query.assignment === "string" ? req.query.assignment : "";
    if (!isPro && !req.sponsoredCard &&
        !(assignmentToken && await useAssignmentSpeechCheck(assignmentToken, userId)) &&
        !await claimFreeMedia(userId)) {
      return res.status(429).json({
        error: "Daily pronunciation limit reached", code: "QUOTA_EXCEEDED",
        used: FREE_DAILY_PRONUNCIATION_LIMIT, limit: FREE_DAILY_PRONUNCIATION_LIMIT
      });
    }

    const { error: incErr } = await supabaseAdmin.rpc("increment_pronunciation_usage", {
      p_user_id: userId,
      p_day: new Date().toISOString().slice(0, 10)
    });
    if (incErr) console.error("[Speech] usage increment error:", incErr.message);

    // Mint a short-lived (~10 min) Azure authorization token.
    const tokenResponse = await fetch(
      `https://${AZURE_SPEECH_REGION}.api.cognitive.microsoft.com/sts/v1.0/issueToken`,
      {
        method: "POST",
        headers: {
          "Ocp-Apim-Subscription-Key": AZURE_SPEECH_KEY,
          "Content-Length": "0"
        }
      }
    );

    if (!tokenResponse.ok) {
      const detail = await tokenResponse.text().catch(() => "");
      console.error("[Speech] issueToken failed:", tokenResponse.status, detail);
      return res.status(502).json({ error: "Could not get speech token.", code: "TOKEN_FAILED" });
    }

    const token = await tokenResponse.text();
    res.json({
      token,
      region: AZURE_SPEECH_REGION,
      plan: isPro ? "pro" : "free"
    });
  } catch (error) {
    console.error("[Speech] token route error:", error);
    res.status(500).json({ error: "Speech token error." });
  }
}


async function analyzeGrammar(sentence, sourceLang) {
  const items = [];

  if (!["zh", "ru", "tr", "de", "es", "fr", "ja"].includes(sourceLang)) {
    return items;
  }

  const library = await getGrammarLibrary(sourceLang);
  const sentenceText = sentence.trim();
  const normalizedSentence = sentenceText.toLowerCase();

  for (const articleId in library) {
    const entry = library[articleId];
    const markers = Array.isArray(entry.markers) ? entry.markers : [];

    let matched = false;
    let matchedText = "";

    for (const rawMarker of markers) {
      const marker = String(rawMarker || "").trim().toLowerCase();
      if (!marker) continue;

      if (sourceLang === "zh") {
        if (normalizedSentence.includes(marker)) {
          matched = true;
          matchedText = rawMarker;
          break;
        }
        continue;
      }

      const words = normalizedSentence
        .replace(/[.,!?;:«»"'()]/g, " ")
        .split(/\s+/)
        .filter(Boolean);

      if (marker.startsWith("-") && marker.endsWith("-")) {
        const infix = marker.slice(1, -1);
        const hasInfix = words.some(word => word.includes(infix));

        if (hasInfix) {
          matched = true;
          matchedText = rawMarker;
          break;
        }
      } else if (marker.startsWith("-")) {
        const suffix = marker.slice(1);
        const hasSuffix = words.some(word => word.endsWith(suffix));

        if (hasSuffix) {
          matched = true;
          matchedText = rawMarker;
          break;
        }
      } else {
        const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regex = new RegExp(
          `(^|\\s|[.,!?;:«»"'()-])${escaped}($|\\s|[.,!?;:«»"'()-])`,
          "i"
        );

        if (regex.test(sentenceText)) {
          matched = true;
          matchedText = rawMarker;
          break;
        }
      }
    }

    if (matched) {
      items.push({
        label: entry.title || matchedText,
        matchedText,
        articleId: entry.id,
        shortExplanation: entry.shortExplanation || ""
      });
    }
  }

  return items;
}

app.post("/api/grammar", async (req, res) => {
  try {
    const { sentence, sourceLang } = req.body;

    if (!sentence || !sourceLang) {
      return res.status(400).json({ error: "Sentence and sourceLang are required." });
    }

    const items = await analyzeGrammar(sentence, sourceLang);
    res.json({ items });
  } catch (error) {
    console.error("Grammar analysis route error:", error);
    res.status(500).json({ error: "Grammar analysis failed." });
  }
});

/* -----------------------------
   ADMIN DASHBOARD
   Everything is counted here and only totals leave the server — no email, name
   or user id reaches the page. Small enough today (hundreds of users) to read the
   tables whole and aggregate in memory.
----------------------------- */

async function fetchAllRows(table, columns, filter = (query) => query) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await filter(supabaseAdmin.from(table).select(columns)).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...data);
    if (data.length < 1000) return rows;
  }
}

// The same rules as getUserPlan, applied to a row already in hand and at any
// moment — so past pronunciation can be attributed to the plan the user had then.
function planStateAt(profile, atMs) {
  if (!profile) return "free";
  const lifetime = ["lifetime", "forever"].includes(profile.plan_provider);
  const paid = profile.plan === "pro" &&
    (lifetime || !profile.plan_ends_at || Date.parse(profile.plan_ends_at) > atMs);
  if (paid) return "pro";
  if (profile.trial_ends_at && Date.parse(profile.trial_ends_at) > atMs) return "trial";
  return "free";
}

function tally(rows, keyOf) {
  const counts = {};
  for (const row of rows) {
    const key = keyOf(row);
    if (key) counts[key] = (counts[key] || 0) + 1;
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1]);
}

// App Store subscriptions for the admin dashboard, from what verify-purchase
// stored. Apple's renewal flag isn't kept (no App Store Server Notifications
// yet), so "renewing" is shown as when each active one is next billed.
// Price is Apple's milliunits, before Apple's commission; the row holds the
// latest transaction, so "billed" counts the purchases and renewals the app
// has seen in the window.
function storeSummary(applePurchases, playPurchases) {
  const now = Date.now();
  const DAY = 864e5;
  const since30 = now - 30 * DAY;
  const live = applePurchases.filter((r) => r.environment !== "sandbox");
  const active = live.filter((r) => r.expires_at && Date.parse(r.expires_at) > now);
  const billed = {};
  for (const r of live) {
    if (r.purchased && Number(r.purchased) >= since30 && r.price && r.currency) {
      billed[r.currency] = (billed[r.currency] || 0) + Number(r.price) / 10; // milliunits → cents
    }
  }
  return {
    apple: {
      active: active.length,
      monthly: active.filter((r) => r.tier === "monthly").length,
      annual: active.filter((r) => r.tier === "annual").length,
      new30: live.filter((r) => Date.parse(r.created_at) >= since30).length,
      lapsed30: live.filter((r) => r.expires_at && Date.parse(r.expires_at) <= now && Date.parse(r.expires_at) >= since30).length,
      dueIn7: active.filter((r) => Date.parse(r.expires_at) <= now + 7 * DAY).length,
      billed30: billed, // cents per currency, gross
      countries: tally(live, (r) => r.storefront)
    },
    play: {
      active: playPurchases.filter((r) => r.expires_at && Date.parse(r.expires_at) > now).length,
      total: playPurchases.length
    }
  };
}

// Website (Stripe) sales for the admin dashboard, last 30 days. Totals only:
// no customer names, emails or ids leave this function. Refunds are netted
// out. Null when Stripe isn't configured; the dashboard hides the card then.
async function stripeSummary(days) {
  if (!stripe) return null;
  const DAY = 864e5;
  const gte = Math.floor((Date.now() - 30 * DAY) / 1000);
  const dayKey = (sec) => new Date(sec * 1000).toISOString().slice(0, 10);
  const [charges, sessions, subscriptions] = await Promise.all([
    stripe.charges.list({ created: { gte }, limit: 100 }).autoPagingToArray({ limit: 5000 }),
    stripe.checkout.sessions.list({ created: { gte }, limit: 100 }).autoPagingToArray({ limit: 5000 }),
    stripe.subscriptions.list({ status: "all", limit: 100 }).autoPagingToArray({ limit: 5000 })
  ]);

  const paid = charges.filter((c) => c.paid && c.status === "succeeded");
  const revenue = {};
  for (const c of paid) {
    revenue[c.currency] = (revenue[c.currency] || 0) + (c.amount - (c.amount_refunded || 0));
  }
  // The chart follows the currency that brought in the most.
  const currency = Object.entries(revenue).sort((a, b) => b[1] - a[1])[0]?.[0] || "usd";
  const byDayMap = Object.fromEntries(days.map((d) => [d, 0]));
  for (const c of paid) {
    const d = dayKey(c.created);
    if (c.currency === currency && d in byDayMap) byDayMap[d] += c.amount - (c.amount_refunded || 0);
  }

  return {
    currency,
    revenue, // minor units (cents) per currency
    revenueByDay: days.map((d) => byDayMap[d]),
    payments: paid.length,
    refunds: paid.filter((c) => (c.amount_refunded || 0) > 0).length,
    checkouts: {
      started: sessions.length,
      completed: sessions.filter((x) => x.status === "complete").length,
      abandoned: sessions.filter((x) => x.status === "expired").length,
      open: sessions.filter((x) => x.status === "open").length
    },
    subscriptions: {
      active: subscriptions.filter((x) => x.status === "active" || x.status === "trialing").length,
      cancelling: subscriptions.filter((x) => x.status === "active" && x.cancel_at_period_end).length,
      cancelled30: subscriptions.filter((x) => x.canceled_at && x.canceled_at >= gte).length,
      pastDue: subscriptions.filter((x) => x.status === "past_due" || x.status === "unpaid").length
    }
  };
}

app.get("/api/admin/stats", requireAdmin, async (_req, res) => {
  try {
    const DAY = 864e5;
    const now = Date.now();
    const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);
    const days = Array.from({ length: 30 }, (_, i) => dayKey(now - (29 - i) * DAY));
    const since = (n) => dayKey(now - (n - 1) * DAY);

    const optional = (promise) => promise.catch((error) => {
      console.error("[Admin] stats:", error.message);
      return [];
    });
    const [profiles, stats, activity, texts, cards, speech, assignments, students, applePurchases, playPurchases] = await Promise.all([
      fetchAllRows("profiles", "id, created_at, plan, plan_provider, plan_ends_at, trial_ends_at, last_platform"),
      fetchAllRows("user_stats", "words_read, words_spoken, longest_streak"),
      fetchAllRows("activity_days", "user_id, day", (q) => q.gte("day", days[0])),
      fetchAllRows("saved_texts", "source_lang, target_lang, created_at"),
      fetchAllRows("flashcards", "lang, created_at"),
      fetchAllRows("pronunciation_usage", "user_id, day, count", (q) => q.gte("day", days[0])),
      optional(fetchAllRows("assignments", "closed_at")),
      optional(fetchAllRows("assignment_students", "joined_at")),
      // Selected fields from Apple's signed transaction: no ids leave here.
      optional(fetchAllRows("apple_purchases",
        "tier, environment, expires_at, created_at, price:raw->info->price, currency:raw->info->currency, storefront:raw->info->storefront, purchased:raw->info->purchaseDate")),
      optional(fetchAllRows("google_play_purchases", "tier, subscription_state, expires_at, created_at"))
    ]);

    const byId = new Map(profiles.map((p) => [p.id, p]));
    const activeSince = (n) => new Set(activity.filter((a) => a.day >= since(n)).map((a) => a.user_id)).size;

    const plans = { pro: 0, trial: 0, free: 0 };
    const paying = {};
    for (const p of profiles) {
      const state = planStateAt(p, now);
      plans[state]++;
      if (state === "pro") paying[p.plan_provider || "unknown"] = (paying[p.plan_provider || "unknown"] || 0) + 1;
    }
    // Lifetime accounts are granted by hand (the owner's, App Review's), not bought.
    const paidCount = Object.entries(paying)
      .filter(([provider]) => !["lifetime", "forever"].includes(provider))
      .reduce((n, [, count]) => n + count, 0);

    const speechByDay = Object.fromEntries(days.map((d) => [d, { pro: 0, trial: 0, free: 0 }]));
    for (const row of speech) {
      if (!speechByDay[row.day]) continue;
      speechByDay[row.day][planStateAt(byId.get(row.user_id), Date.parse(`${row.day}T12:00:00Z`))] += row.count || 0;
    }

    const used = stats.filter((s) => (s.words_read || 0) > 0).length;

    // Stripe is optional: a failure there shouldn't take the dashboard down.
    const website = await stripeSummary(days).catch((error) => {
      console.error("[Admin] stripe summary:", error.message);
      return { error: "Stripe numbers unavailable." };
    });
    res.json({
      generatedAt: new Date(now).toISOString(),
      days,
      users: {
        total: profiles.length,
        new7: profiles.filter((p) => p.created_at >= since(7)).length,
        new30: profiles.filter((p) => p.created_at >= since(30)).length,
        signupsByDay: days.map((d) => profiles.filter((p) => (p.created_at || "").startsWith(d)).length),
        activated: used
      },
      activity: {
        today: activeSince(1),
        week: activeSince(7),
        month: activeSince(30),
        byDay: days.map((d) => new Set(activity.filter((a) => a.day === d).map((a) => a.user_id)).size),
        spoke: stats.filter((s) => (s.words_spoken || 0) > 0).length,
        streak3: stats.filter((s) => (s.longest_streak || 0) >= 3).length,
        streak7: stats.filter((s) => (s.longest_streak || 0) >= 7).length
      },
      plans: { ...plans, paying: paidCount, byProvider: paying },
      website,
      stores: storeSummary(applePurchases, playPurchases),
      languages: {
        reading: tally(texts, (t) => t.source_lang),
        pairs: tally(texts, (t) => t.source_lang && t.target_lang && `${t.source_lang} → ${t.target_lang}`).slice(0, 8),
        cards: tally(cards, (c) => c.lang)
      },
      content: {
        texts: texts.length,
        texts7: texts.filter((t) => t.created_at >= since(7)).length,
        cards: cards.length,
        cards7: cards.filter((c) => c.created_at >= since(7)).length
      },
      platforms: tally(profiles, (p) => p.last_platform || "not recorded"),
      speech: {
        byDay: days.map((d) => speechByDay[d]),
        total30: speech.reduce((n, row) => n + (row.count || 0), 0)
      },
      teachers: {
        assignments: assignments.length,
        open: assignments.filter((a) => !a.closed_at).length,
        students: students.length
      }
    });
  } catch (error) {
    console.error("[Admin] stats error:", error.message);
    res.status(500).json({ error: "Could not build stats." });
  }
});

/* -----------------------------
   IN-APP MESSAGES
   Written from the admin dashboard (backend/18-announcements.sql). Signed-in
   users get the live ones for their platform, UI language and app version;
   the client shows each once per device.
----------------------------- */
const ANNOUNCEMENT_FIELDS = "id, title, body, cta_label, cta_action, platform, ui_lang, below_version, active, starts_at, ends_at, created_at";

// "1.0.4" < "1.0.10": compare numerically, part by part.
function versionLessThan(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y;
  }
  return false;
}

const sendNewsPush = newsPush(app,supabaseAdmin,extractUser,requireUser,id=>getUserPlan(id,true));
const newsFields = ANNOUNCEMENT_FIELDS + ",audience,template";

app.get("/api/announcements", extractUser, requireUser, async (req, res) => {
  const platform = ["ios", "android", "web"].includes(req.query.platform) ? req.query.platform : "web";
  const lang = /^[a-z]{2}$/.test(String(req.query.lang || "")) ? req.query.lang : "en";
  const version = /^\d+(\.\d+){0,3}$/.test(String(req.query.version || "")) ? req.query.version : null;
  const platforms = ["all", platform, ...(platform === "web" ? [] : ["app"])];
  const nowIso = new Date().toISOString();
  try {
    const live = table => supabaseAdmin.from(table)
      .select(table==="news" ? newsFields : ANNOUNCEMENT_FIELDS)
      .eq("active", true).lte("starts_at", nowIso)
      .or(`ends_at.is.null,ends_at.gt.${nowIso}`)
      .in("platform", platforms).or(`ui_lang.is.null,ui_lang.eq.${lang}`)
      .order("starts_at", {ascending:false});
    const [legacy,current,profile]=await Promise.all([
      live("announcements"),live("news"),getUserPlan(req.user.id,true)
    ]);
    if (legacy.error || current.error) throw legacy.error || current.error;
    const messages=[...current.data,...legacy.data]
      .filter(m=>eligible(m,profile))
      .filter(m=>!m.below_version || (platform!=="web" && version && versionLessThan(version,m.below_version)))
      .sort((a,b)=>Date.parse(b.starts_at)-Date.parse(a.starts_at)).slice(0,10)
      .map(m=>{
        const {id,title,body,cta_label,cta_action}=localized(m,lang);
        return {id,title,body,cta_label,cta_action};
      });
    res.json({ messages });
  } catch (error) {
    console.error("[announcements]", error.message || error);
    res.json({ messages: [] }); // never block the app over a message
  }
});

app.get("/api/admin/announcements", requireAdmin, async (_req, res) => {
  const [old,current]=await Promise.all(["announcements","news"].map(table=>
    supabaseAdmin.from(table).select(table==="news"?newsFields:ANNOUNCEMENT_FIELDS)
      .order("created_at",{ascending:false}).limit(50)));
  if(old.error || current.error) return res.status(500).json({error:"Could not load announcements"});
  const messages=[...current.data,...old.data].sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at)).slice(0,50);
  res.json({messages});
});

app.post("/api/admin/test-ios",requireAdmin,async(req,res)=>{
  try {
    const result=await testApplePush(supabaseAdmin,req.body?.email);
    res.status(result.accepted?200:400).json(result);
  } catch(e) {
    res.status(502).json({error:e.statusCode?"Apple rejected the test (HTTP "+e.statusCode+").":"Check Render APNS_KEY_ID, apns.p8 and database connection."});
  }
});

app.post("/api/admin/test-android",requireAdmin,async(req,res)=>{
  try {
    const result=await testAndroidPush(supabaseAdmin,req.body?.email);
    res.status(result.accepted?200:400).json(result);
  } catch(e) {
    res.status(502).json({error:e.statusCode?"Firebase rejected the test (HTTP "+e.statusCode+").":"Check Render firebase.json and database connection."});
  }
});

app.post("/api/admin/news", requireAdmin, async (req, res) => {
  const b = req.body || {};
  const clean = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const row = {
    audience: clean(b.audience) || "all",
    title: clean(b.title),
    body: clean(b.body) || "",
    cta_label: clean(b.cta_label),
    cta_action: clean(b.cta_action),
    platform: clean(b.platform) || "all",
    ui_lang: clean(b.ui_lang),
    below_version: clean(b.below_version),
    ends_at: clean(b.ends_at),
  };
  if (row.ends_at && !(Date.parse(row.ends_at)>Date.now())) return res.status(400).json({error:"Choose a future end date."});
  if (b.androidPush===true) {
    if (!["android","all"].includes(row.platform) || row.below_version)
      return res.status(400).json({error:"Android push requires Android or Everyone without a version filter."});
    try { await firebaseAuth(); } catch { return res.status(503).json({error:"Check firebase.json on Render."}); }
  }
  if (b.iosPush===true) {
    if (!["ios","all"].includes(row.platform) || row.below_version)
      return res.status(400).json({error:"iOS push requires iOS or Everyone without a version filter."});
    try { appleAuth(); } catch { return res.status(503).json({error:"Check APNS_KEY_ID and apns.p8 on Render."}); }
  }
  if (b.push && (!["web","all"].includes(row.platform) || row.below_version || row.cta_action==="update"))
    return res.status(400).json({error:"Web push requires Website or Everyone, without app version or store actions."});
  if (!row.title) return res.status(400).json({ error: "A title is required." });
  if (row.cta_action && !row.cta_label) return res.status(400).json({ error: "A button needs a label." });
  // The database checks the rest (allowed values, lengths, version format).
  const { data, error } = await supabaseAdmin.from("news").insert(row).select(newsFields).single();
  if (error) return res.status(400).json({ error: error.message });
  const push=(b.push===true || b.iosPush===true || b.androidPush===true) ? await sendNewsPush(data,{web:b.push===true,ios:b.iosPush===true,android:b.androidPush===true}).catch(()=>({incomplete:true})) : null;
  res.json({ message:data, push });
});

app.patch("/api/admin/announcements/:id", requireAdmin, async (req, res) => {
  if (typeof req.body?.active !== "boolean") return res.status(400).json({ error: "Send { active: true|false }." });
  const current=req.body.source==="news";
  const { data, error } = await supabaseAdmin
    .from(current?"news":"announcements")
    .update({ active: req.body.active })
    .eq("id", req.params.id)
    .select(current?newsFields:ANNOUNCEMENT_FIELDS)
    .single();
  if (error) return res.status(400).json({ error: error.message });
  res.json({ message: data });
});

app.post("/api/admin/reload-grammar", requireAdmin, async (req, res) => {
  try {
    grammarCache.zh = {
      data: await loadGrammarFromSheet("GrammarZH"),
      loadedAt: Date.now()
    };

    grammarCache.ru = {
      data: await loadGrammarFromSheet("GrammarRu"),
      loadedAt: Date.now()
    };

    grammarCache.tr = {
      data: await loadGrammarFromSheet("GrammarTR"),
      loadedAt: Date.now()
    };

    grammarCache.de = {
      data: await loadGrammarFromSheet("GrammarDe"),
      loadedAt: Date.now()
    };

    grammarCache.es = {
      data: await loadGrammarFromSheet("GrammarEs"),
      loadedAt: Date.now()
    };

    grammarCache.fr = {
      data: await loadGrammarFromSheet("GrammarFr"),
      loadedAt: Date.now()
    };

    grammarCache.ja = {
      data: await loadGrammarFromSheet("GrammarJa"),
      loadedAt: Date.now()
    };

    res.json({ ok: true, message: "Grammar cache reloaded" });
  } catch (error) {
    console.error("Reload error:", error);
    res.status(500).json({ error: "Reload failed" });
  }
});

app.get("/api/grammar/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const lang = (req.query.lang || "zh").trim();

    const library = await getGrammarLibrary(lang);
    const article = library[id] || null;

    if (!article) {
      return res.status(404).json({ error: "Article not found" });
    }

    res.json(article);
  } catch (error) {
    console.error("Grammar lookup error:", error);
    res.status(500).json({ error: "Failed to load grammar article" });
  }
});

app.get("/api/game-texts/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const lang = (req.query.lang || "zh").trim();

    const response = await fetch(process.env.GAME_TEXTS_SHEET_URL);
    const csv = await response.text();

    const parsed = Papa.parse(csv, {
      header: true,
      skipEmptyLines: true
    });

    const row = parsed.data.find(
      item => item.id === id && (item.lang || "").trim() === lang
    );

    if (!row) {
      return res.status(404).json({ error: "Game text not found" });
    }

    const sentences = splitIntoSentences(row.text);

    res.json({
      id: row.id,
      title: row.title,
      level: row.level,
      topic: row.topic,
      sentences
    });
  } catch (error) {
    console.error("Game text lesson load error:", error);
    res.status(500).json({ error: "Could not load sheet lesson" });
  }
});

async function loadGrammarFromSheet(sheetName) {
  try {
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: GRAMMAR_SHEET_ID,
      range: `${sheetName}!A1:M`
    });

    const rows = response.data.values || [];

    if (!rows.length) {
      return {};
    }

    const headers = rows[0];
    const dataRows = rows.slice(1);

    const library = {};

    for (const row of dataRows) {
      const item = {};

      headers.forEach((header, index) => {
        item[header] = row[index] || "";
      });

      if (!item.id) continue;

      const markers = (item.markers || "")
        .split(",")
        .map(s => s.trim())
        .filter(Boolean);

      library[item.id] = {
        id: item.id,
        title: item.title || "",
        level: item.level || "",
        category: item.category || "",
        shortExplanation: item.shortExplanation || "",
        fullExplanation: item.fullExplanation || "",
        markers,
        ex1_ch: item.ex1_ch || "",
        ex1_py: item.ex1_py || "",
        ex2_ch: item.ex2_ch || "",
        ex2_py: item.ex2_py || "",
        ex3_ch: item.ex3_ch || "",
        ex3_py: item.ex3_py || ""
      };
    }

    return library;
  } catch (error) {
    console.error(`Could not load grammar sheet ${sheetName}:`, error);
    return {};
  }
}

//grammar from DB
async function getGrammarLibrary(lang) {
  const now = Date.now();

  if (
    grammarCache[lang] &&
    grammarCache[lang].data &&
    now - grammarCache[lang].loadedAt < CACHE_TTL_MS
  ) {
    return grammarCache[lang].data;
  }

  let sheetName = "";

  if (lang === "zh") {
    sheetName = "GrammarZH";
  } else if (lang === "ru") {
    sheetName = "GrammarRu";
  } else if (lang === "tr") {
    sheetName = "GrammarTR";
  } else if (lang === "de") {
    sheetName = "GrammarDe";
  } else if (lang === "es") {
    sheetName = "GrammarEs";
  } else if (lang === "fr") {
    sheetName = "GrammarFr";
  } else if (lang === "ja") {
    sheetName = "GrammarJa";
  }else {
    return {};
  }

  const library = await loadGrammarFromSheet(sheetName);

  grammarCache[lang] = {
    data: library,
    loadedAt: now
  };

  return library;
}

app.get("/api/grammar-list", async (req, res) => {
  try {
    const lang = (req.query.lang || "zh").trim();
    const library = await getGrammarLibrary(lang);

    const items = Object.values(library).map(item => ({
      id: item.id,
      title: item.title,
      level: item.level,
      category: item.category,
      shortExplanation: item.shortExplanation
    }));

    res.json({ items });
  } catch (error) {
    console.error("Grammar list error:", error);
    res.status(500).json({ error: "Failed to load grammar list" });
  }
});

app.use("/exports", express.static(path.join(__dirname, "public", "exports")));

app.get("/video-player.html", (req, res) => {
  res.sendFile(path.join(__dirname, "..", "frontend", "video-player.html"));
});

/* -----------------------------
   CLASS ASSIGNMENTS (Stage 1)
   A teacher on Pro (or in the trial) turns a text into an assignment link.
   Students sign in, read, do the exercises and say the text aloud; their
   results go back to the teacher. For joined students on the free plan,
   speaking on the assignment is unlocked (capped per student) and opening its
   text doesn't use up their free text of the day. Tables: 15-assignments.sql.
----------------------------- */

const assignmentLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || "anonymous",
  message: { error: "Too many requests. Please try again later.", code: "RATE_LIMITED" }
});

const ASSIGNMENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireAssignments(res) {
  if (hasSupabaseServiceRole) return true;
  res.status(503).json({ error: "Assignments are not configured on this server." });
  return false;
}

function assignmentNotFound(res) {
  return res.status(404).json({ error: "This assignment link doesn't work.", code: "ASSIGNMENT_NOT_FOUND" });
}

function displayNameFor(user) {
  const name = String(user?.user_metadata?.full_name || "").trim();
  return (name || String(user?.email || "").split("@")[0] || "Student").slice(0, 60);
}

async function findAssignmentByToken(token) {
  if (!isAssignmentToken(token)) return null;
  const { data, error } = await supabaseAdmin.from("assignments").select("*").eq("token", token).maybeSingle();
  if (error) throw error;
  return data;
}

async function findAssignmentMember(assignmentId, userId) {
  const { data, error } = await supabaseAdmin
    .from("assignment_students")
    .select("display_name, speech_checks")
    .eq("assignment_id", assignmentId)
    .eq("student_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function countAssignmentStudents(assignmentId) {
  const { count, error } = await supabaseAdmin
    .from("assignment_students")
    .select("student_id", { count: "exact", head: true })
    .eq("assignment_id", assignmentId);
  if (error) throw error;
  return count || 0;
}

// For /api/check-text-quota: has this user joined the open assignment?
async function isJoinedAssignment(token, userId) {
  if (!hasSupabaseServiceRole || !isAssignmentToken(token)) return false;
  try {
    const assignment = await findAssignmentByToken(token);
    if (!assignment || assignment.closed_at) return false;
    return Boolean(await findAssignmentMember(assignment.id, userId));
  } catch (error) {
    console.error("[Assignments] membership check error:", error.message);
    return false;
  }
}

// For /api/speech-token: uses one of the student's speaking checks on this
// assignment. False when speaking isn't unlocked for them.
async function useAssignmentSpeechCheck(token, userId) {
  if (!hasSupabaseServiceRole || !isAssignmentToken(token)) return false;
  try {
    const assignment = await findAssignmentByToken(token);
    if (!assignment || assignment.closed_at) return false;
    const member = await findAssignmentMember(assignment.id, userId);
    if (!member || member.speech_checks >= speechCheckLimit(assignment.sentences?.length || 0)) return false;
    const { error } = await supabaseAdmin
      .from("assignment_students")
      .update({ speech_checks: member.speech_checks + 1 })
      .eq("assignment_id", assignment.id)
      .eq("student_id", userId);
    if (error) console.error("[Assignments] speech check count error:", error.message);
    return true;
  } catch (error) {
    console.error("[Assignments] speech check error:", error.message);
    return false;
  }
}

// Teacher: create an assignment from the open text.
app.post("/api/assignments", extractUser, requireUser, assignmentLimiter, async (req, res) => {
  if (!requireAssignments(res)) return;
  try {
    const { effectivePlan } = await getUserPlan(req.user.id);
    if (effectivePlan !== "pro") {
      return res.status(403).json({ error: "Creating assignments is a Pro feature.", code: "PRO_FEATURE" });
    }

    const { value, error } = validateAssignmentInput(req.body);
    if (error) return res.status(400).json({ error });

    const { data, error: insertError } = await supabaseAdmin
      .from("assignments")
      .insert({
        token: crypto.randomBytes(16).toString("base64url"),
        teacher_id: req.user.id,
        title: value.title,
        source_lang: value.sourceLang,
        target_lang: value.targetLang,
        text: value.text,
        sentences: value.sentences,
        include_exercises: value.includeExercises,
        due_date: value.dueDate,
        max_students: MAX_STUDENTS_PER_ASSIGNMENT
      })
      .select("id, token")
      .single();
    if (insertError) throw insertError;

    res.json({ id: data.id, token: data.token });
  } catch (error) {
    console.error("[Assignments] create error:", error.message);
    res.status(500).json({ error: "Could not create the assignment." });
  }
});

// Teacher and student: assignments I created and assignments I joined.
app.get("/api/assignments", extractUser, requireUser, async (req, res) => {
  if (!requireAssignments(res)) return;
  try {
    const userId = req.user.id;
    const [createdResult, membershipsResult] = await Promise.all([
      supabaseAdmin
        .from("assignments")
        .select("id, token, title, source_lang, due_date, include_exercises, closed_at, created_at")
        .eq("teacher_id", userId)
        .order("created_at", { ascending: false })
        .limit(100),
      supabaseAdmin
        .from("assignment_students")
        .select("assignment_id, joined_at")
        .eq("student_id", userId)
        .order("joined_at", { ascending: false })
        .limit(100)
    ]);
    if (createdResult.error) throw createdResult.error;
    if (membershipsResult.error) throw membershipsResult.error;

    const created = createdResult.data || [];
    const studentCounts = new Map();
    if (created.length) {
      const { data: rows, error } = await supabaseAdmin
        .from("assignment_students")
        .select("assignment_id")
        .in("assignment_id", created.map(a => a.id));
      if (error) throw error;
      rows.forEach(r => studentCounts.set(r.assignment_id, (studentCounts.get(r.assignment_id) || 0) + 1));
    }

    let joined = [];
    const joinedIds = (membershipsResult.data || []).map(m => m.assignment_id);
    if (joinedIds.length) {
      const [assignmentsResult, attemptsResult] = await Promise.all([
        supabaseAdmin
          .from("assignments")
          .select("id, token, title, source_lang, due_date, include_exercises, closed_at")
          .in("id", joinedIds),
        supabaseAdmin
          .from("assignment_attempts")
          .select("assignment_id, kind, score, correct, total, mistakes, created_at")
          .eq("student_id", userId)
          .in("assignment_id", joinedIds)
      ]);
      if (assignmentsResult.error) throw assignmentsResult.error;
      if (attemptsResult.error) throw attemptsResult.error;

      const byId = new Map(assignmentsResult.data.map(a => [a.id, a]));
      joined = joinedIds.map(id => byId.get(id)).filter(Boolean).map(a => {
        const summary = summarizeStudent(attemptsResult.data.filter(t => t.assignment_id === a.id));
        return {
          token: a.token,
          title: a.title,
          sourceLang: a.source_lang,
          dueDate: a.due_date,
          includeExercises: a.include_exercises,
          closed: Boolean(a.closed_at),
          speakingBest: summary.speaking?.best ?? null,
          exercisesDone: Boolean(summary.exercises)
        };
      });
    }

    res.json({
      maxStudents: MAX_STUDENTS_PER_ASSIGNMENT,
      created: created.map(a => ({
        id: a.id,
        token: a.token,
        title: a.title,
        sourceLang: a.source_lang,
        dueDate: a.due_date,
        includeExercises: a.include_exercises,
        closed: Boolean(a.closed_at),
        createdAt: a.created_at,
        studentCount: studentCounts.get(a.id) || 0
      })),
      joined
    });
  } catch (error) {
    console.error("[Assignments] list error:", error.message);
    res.status(500).json({ error: "Could not load assignments." });
  }
});

// Teacher: every student's results for one assignment.
app.get("/api/assignments/:id/results", extractUser, requireUser, async (req, res) => {
  if (!requireAssignments(res)) return;
  const { id } = req.params;
  if (!ASSIGNMENT_ID_RE.test(id)) return assignmentNotFound(res);

  try {
    const { data: assignment, error } = await supabaseAdmin
      .from("assignments")
      .select("id, token, title, source_lang, sentences, include_exercises, due_date, closed_at, max_students, created_at")
      .eq("id", id)
      .eq("teacher_id", req.user.id)
      .maybeSingle();
    if (error) throw error;
    if (!assignment) return assignmentNotFound(res);

    const [studentsResult, attemptsResult] = await Promise.all([
      supabaseAdmin
        .from("assignment_students")
        .select("student_id, display_name, joined_at")
        .eq("assignment_id", id)
        .order("joined_at", { ascending: true }),
      supabaseAdmin
        .from("assignment_attempts")
        .select("student_id, kind, score, sentence_scores, correct, skipped, total, mistakes, created_at")
        .eq("assignment_id", id)
        .order("created_at", { ascending: false })
        .limit(3000)
    ]);
    if (studentsResult.error) throw studentsResult.error;
    if (attemptsResult.error) throw attemptsResult.error;

    // Student ids stay on the server; the teacher only sees names and results.
    res.json({
      assignment: {
        id: assignment.id,
        token: assignment.token,
        title: assignment.title,
        sourceLang: assignment.source_lang,
        sentences: assignment.sentences || [],
        includeExercises: assignment.include_exercises,
        dueDate: assignment.due_date,
        closed: Boolean(assignment.closed_at),
        maxStudents: assignment.max_students,
        createdAt: assignment.created_at
      },
      students: studentsResult.data.map(s => ({
        name: s.display_name,
        joinedAt: s.joined_at,
        ...summarizeStudent(attemptsResult.data.filter(a => a.student_id === s.student_id))
      }))
    });
  } catch (error) {
    console.error("[Assignments] results error:", error.message);
    res.status(500).json({ error: "Could not load the results." });
  }
});

// Teacher: close an assignment (no new students or results) or reopen it.
app.post("/api/assignments/:id/close", extractUser, requireUser, async (req, res) => {
  if (!requireAssignments(res)) return;
  const { id } = req.params;
  if (!ASSIGNMENT_ID_RE.test(id)) return assignmentNotFound(res);

  const closed = req.body?.closed !== false;
  const { data, error } = await supabaseAdmin
    .from("assignments")
    .update({ closed_at: closed ? new Date().toISOString() : null })
    .eq("id", id)
    .eq("teacher_id", req.user.id)
    .select("id")
    .maybeSingle();
  if (error) {
    console.error("[Assignments] close error:", error.message);
    return res.status(500).json({ error: "Could not update the assignment." });
  }
  if (!data) return assignmentNotFound(res);
  res.json({ closed });
});

// Anyone with the link: what the assignment is, before signing in.
app.get("/api/assignment-links/:token", extractUser, async (req, res) => {
  if (!requireAssignments(res)) return;
  try {
    const assignment = await findAssignmentByToken(req.params.token);
    if (!assignment) return assignmentNotFound(res);

    const isTeacher = req.user?.id === assignment.teacher_id;
    const [member, studentCount, teacherResult] = await Promise.all([
      req.user ? findAssignmentMember(assignment.id, req.user.id) : null,
      countAssignmentStudents(assignment.id),
      supabaseAdmin.auth.admin.getUserById(assignment.teacher_id)
    ]);

    res.json({
      title: assignment.title,
      sourceLang: assignment.source_lang,
      teacherName: teacherResult?.data?.user ? displayNameFor(teacherResult.data.user) : "",
      sentenceCount: assignment.sentences?.length || 0,
      includeExercises: assignment.include_exercises,
      dueDate: assignment.due_date,
      closed: Boolean(assignment.closed_at),
      full: !member && studentCount >= assignment.max_students,
      joined: Boolean(member),
      isTeacher
    });
  } catch (error) {
    console.error("[Assignments] preview error:", error.message);
    res.status(500).json({ error: "Could not load the assignment." });
  }
});

// Student: join (or come back) and get the text.
app.post("/api/assignment-links/:token/join", extractUser, requireUser, assignmentLimiter, async (req, res) => {
  if (!requireAssignments(res)) return;
  try {
    const assignment = await findAssignmentByToken(req.params.token);
    if (!assignment) return assignmentNotFound(res);

    const userId = req.user.id;
    const isTeacher = assignment.teacher_id === userId;
    const member = await findAssignmentMember(assignment.id, userId);
    const typedName = String(req.body?.displayName || "").trim().slice(0, 60);

    if (!member && !isTeacher) {
      if (assignment.closed_at) {
        return res.status(403).json({ error: "This assignment is closed.", code: "ASSIGNMENT_CLOSED" });
      }
      if ((await countAssignmentStudents(assignment.id)) >= assignment.max_students) {
        return res.status(403).json({ error: "This assignment is full.", code: "ASSIGNMENT_FULL" });
      }
      const { error } = await supabaseAdmin
        .from("assignment_students")
        .insert({ assignment_id: assignment.id, student_id: userId, display_name: typedName || displayNameFor(req.user) });
      if (error && error.code !== "23505") throw error;
    } else if (member && typedName && typedName !== member.display_name) {
      const { error } = await supabaseAdmin
        .from("assignment_students")
        .update({ display_name: typedName })
        .eq("assignment_id", assignment.id)
        .eq("student_id", userId);
      if (error) console.error("[Assignments] rename error:", error.message);
    }

    res.json({
      title: assignment.title,
      text: assignment.text,
      sentences: assignment.sentences || [],
      sourceLang: assignment.source_lang,
      targetLang: assignment.target_lang,
      includeExercises: assignment.include_exercises,
      dueDate: assignment.due_date,
      isTeacher
    });
  } catch (error) {
    console.error("[Assignments] join error:", error.message);
    res.status(500).json({ error: "Could not open the assignment." });
  }
});

// Student: send a finished result (speaking or exercises).
app.post("/api/assignment-links/:token/submit", extractUser, requireUser, assignmentLimiter, async (req, res) => {
  if (!requireAssignments(res)) return;
  try {
    const assignment = await findAssignmentByToken(req.params.token);
    if (!assignment) return assignmentNotFound(res);
    if (assignment.closed_at) {
      return res.status(403).json({ error: "This assignment is closed.", code: "ASSIGNMENT_CLOSED" });
    }

    const userId = req.user.id;
    if (!(await findAssignmentMember(assignment.id, userId))) {
      return res.status(403).json({ error: "Join the assignment first.", code: "NOT_JOINED" });
    }

    const { value, error } = validateAttempt(req.body, assignment.sentences?.length || 0);
    if (error) return res.status(400).json({ error });

    const { error: insertError } = await supabaseAdmin
      .from("assignment_attempts")
      .insert({ ...value, assignment_id: assignment.id, student_id: userId });
    if (insertError) throw insertError;

    res.json({ ok: true });
  } catch (error) {
    console.error("[Assignments] submit error:", error.message);
    res.status(500).json({ error: "Could not save the result." });
  }
});

/* -----------------------------
   BUG REPORTS
   Saved to bug_reports (so none are lost) and emailed to support through
   Resend when RESEND_API_KEY is set. Replying to the email reaches the user.
----------------------------- */

// Keyed by user: behind Render's proxy every request shares one IP.
const bugReportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || "anonymous",
  message: { error: "Too many reports. Please try again later.", code: "RATE_LIMITED" }
});

async function sendBugReportEmail(report) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return false;

  const { subject, text, html } = buildBugReportEmail(report);
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.BUG_REPORT_FROM || "Magic Read <bugs@magicread.app>",
        to: [process.env.BUG_REPORT_TO || "support@magicread.app"],
        ...(report.email ? { reply_to: report.email } : {}),
        subject,
        text,
        html
      })
    });
    if (!response.ok) {
      console.error("[BugReport] Email failed:", response.status, (await response.text()).slice(0, 200));
      return false;
    }
    return true;
  } catch (error) {
    console.error("[BugReport] Email error:", error.message);
    return false;
  }
}

app.post("/api/bug-report", extractUser, requireUser, bugReportLimiter, async (req, res) => {
  const message = String(req.body?.message || "").trim().slice(0, MAX_REPORT_LENGTH);
  if (message.length < 5) {
    return res.status(400).json({ error: "Please describe the problem.", code: "TOO_SHORT" });
  }

  const report = {
    email: req.user.email || "",
    userId: req.user.id,
    message,
    context: sanitizeReportContext(req.body?.context)
  };

  let reportId = null;
  if (hasSupabaseServiceRole) {
    const { data, error } = await supabaseAdmin
      .from("bug_reports")
      .insert({ user_id: report.userId, email: report.email, message, context: report.context })
      .select("id")
      .single();
    if (error) console.error("[BugReport] Save failed:", error.message);
    reportId = data?.id || null;
  }

  const emailed = await sendBugReportEmail({ ...report, reportId });
  if (reportId && emailed) {
    const { error } = await supabaseAdmin.from("bug_reports").update({ emailed: true }).eq("id", reportId);
    if (error) console.error("[BugReport] Mark emailed failed:", error.message);
  }

  if (!reportId && !emailed) {
    return res.status(500).json({ error: "Could not send the report." });
  }
  res.json({ ok: true });
});

/* -----------------------------
   DECK SHARING
   A share link carries an unguessable token (deck_shares). Anyone with it can
   preview the deck; signed-in users add their own copy of the cards — never
   the owner's review progress. Stopping sharing deletes the token, so the old
   link stops working.
----------------------------- */

const SHARED_DECK_PREVIEW_CARDS = 8;
const SHARED_DECK_MAX_CARDS = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const deckImportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || "anonymous",
  message: { error: "Too many imports. Please try again later.", code: "RATE_LIMITED" }
});

function requireDeckSharing(res) {
  if (hasSupabaseServiceRole) return true;
  res.status(503).json({ error: "Deck sharing is not configured on this server." });
  return false;
}

function sharedDeckNotFound(res) {
  return res.status(404).json({ error: "This link doesn't work anymore.", code: "SHARE_NOT_FOUND" });
}

async function findSharedDeck(token) {
  const { data: share, error } = await supabaseAdmin
    .from("deck_shares")
    .select("deck_id, owner_id")
    .eq("token", token)
    .maybeSingle();
  if (error) throw error;
  if (!share) return null;

  const { data: deck, error: deckError } = await supabaseAdmin
    .from("flashcard_decks")
    .select("id, name, lang")
    .eq("id", share.deck_id)
    .maybeSingle();
  if (deckError) throw deckError;
  return deck ? { ...deck, ownerId: share.owner_id } : null;
}

app.post("/api/decks/:deckId/share", extractUser, requireUser, async (req, res) => {
  if (!requireDeckSharing(res)) return;
  const { deckId } = req.params;
  if (!UUID_RE.test(deckId)) return res.status(400).json({ error: "Invalid deck." });

  try {
    const { data: deck, error: deckError } = await supabaseAdmin
      .from("flashcard_decks")
      .select("id")
      .eq("id", deckId)
      .eq("user_id", req.user.id)
      .maybeSingle();
    if (deckError) throw deckError;
    if (!deck) return res.status(404).json({ error: "Deck not found." });

    const { data: existing, error: existingError } = await supabaseAdmin
      .from("deck_shares")
      .select("token")
      .eq("deck_id", deckId)
      .maybeSingle();
    if (existingError) throw existingError;
    if (existing) return res.json({ token: existing.token });

    const token = crypto.randomBytes(16).toString("base64url");
    const { error } = await supabaseAdmin
      .from("deck_shares")
      .insert({ token, deck_id: deckId, owner_id: req.user.id });
    if (error?.code === "23505") {
      // A second tap created the link first — hand back that one.
      const { data: winner, error: winnerError } = await supabaseAdmin
        .from("deck_shares")
        .select("token")
        .eq("deck_id", deckId)
        .single();
      if (winnerError) throw winnerError;
      return res.json({ token: winner.token });
    }
    if (error) throw error;
    res.json({ token });
  } catch (error) {
    console.error("[DeckShare] Create link error:", error.message);
    res.status(500).json({ error: "Could not create the share link." });
  }
});

app.delete("/api/decks/:deckId/share", extractUser, requireUser, async (req, res) => {
  if (!requireDeckSharing(res)) return;
  const { deckId } = req.params;
  if (!UUID_RE.test(deckId)) return res.status(400).json({ error: "Invalid deck." });

  const { error } = await supabaseAdmin
    .from("deck_shares")
    .delete()
    .eq("deck_id", deckId)
    .eq("owner_id", req.user.id);
  if (error) {
    console.error("[DeckShare] Stop sharing error:", error.message);
    return res.status(500).json({ error: "Could not stop sharing." });
  }
  res.json({ ok: true });
});

// Public preview: works signed out, so the link can bring in new sign-ups.
app.get("/api/shared-decks/:token", extractUser, async (req, res) => {
  if (!requireDeckSharing(res)) return;
  const { token } = req.params;
  if (!isShareToken(token)) return sharedDeckNotFound(res);

  try {
    const deck = await findSharedDeck(token);
    if (!deck) return sharedDeckNotFound(res);

    const { data: cards, count, error } = await supabaseAdmin
      .from("flashcards")
      .select("word, pinyin, translation", { count: "exact" })
      .eq("deck_id", deck.id)
      .order("created_at", { ascending: true })
      .limit(SHARED_DECK_PREVIEW_CARDS);
    if (error) throw error;

    res.json({
      name: deck.name,
      lang: deck.lang,
      cardCount: count || 0,
      preview: cards || [],
      isOwner: req.user?.id === deck.ownerId
    });
  } catch (error) {
    console.error("[DeckShare] Preview error:", error.message);
    res.status(500).json({ error: "Could not load the shared deck." });
  }
});

// Every account starts with a deck called "My first deck", so sharing a default
// deck handed the recipient a second deck with the same name — indistinguishable
// in the dropdown, and easy to mistake for the words having gone missing.
async function uniqueDeckName(userId, wanted) {
  // Trim before falling back: a name of only spaces is truthy but useless.
  const desired = (wanted || "").trim() || "Shared deck";
  const { data, error } = await supabaseAdmin
    .from("flashcard_decks")
    .select("name")
    .eq("user_id", userId);
  if (error) return desired;

  const taken = new Set((data || []).map((d) => d.name));
  if (!taken.has(desired)) return desired;
  if (!taken.has(`${desired} (shared)`)) return `${desired} (shared)`;
  for (let n = 2; n < 50; n++) {
    const candidate = `${desired} (shared ${n})`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${desired} (shared ${Date.now()})`;
}

// Returns the deck this user already made from this link, if any. A missing
// column just means nothing has been recorded yet.
async function findImportedDeck(userId, token) {
  const { data, error } = await supabaseAdmin
    .from("flashcard_decks")
    .select("id, name")
    .eq("user_id", userId)
    .eq("imported_from_token", token)
    .maybeSingle();
  if (error) return null;
  return data || null;
}

app.post("/api/shared-decks/:token/import", extractUser, requireUser, deckImportLimiter, async (req, res) => {
  if (!requireDeckSharing(res)) return;
  const { token } = req.params;
  if (!isShareToken(token)) return sharedDeckNotFound(res);

  try {
    const deck = await findSharedDeck(token);
    if (!deck) return sharedDeckNotFound(res);

    const userId = req.user.id;
    if (deck.ownerId === userId) {
      return res.status(400).json({ error: "This is already your deck.", code: "OWN_DECK" });
    }

    const { data: cards, error: cardsError } = await supabaseAdmin
      .from("flashcards")
      .select("word, pinyin, sentence, sentence_pinyin, translation, lang, definition")
      .eq("deck_id", deck.id)
      .order("created_at", { ascending: true })
      .limit(SHARED_DECK_MAX_CARDS);
    if (cardsError) throw cardsError;

    const { effectivePlan } = await getUserPlan(userId);
    if (effectivePlan !== "pro") return res.status(403).json({code:"PRO_FEATURE", error:"Deck import requires Pro"});
    const [decksResult, cardsResult] = await Promise.all([
      supabaseAdmin.from("flashcard_decks").select("id", { count: "exact", head: true }).eq("user_id", userId),
      supabaseAdmin.from("flashcards").select("id", { count: "exact", head: true }).eq("user_id", userId)
    ]);
    if (decksResult.error) throw decksResult.error;
    if (cardsResult.error) throw cardsResult.error;

    const plan = planDeckImport({
      isPro: effectivePlan === "pro",
      deckCount: decksResult.count || 0,
      cardCount: cardsResult.count || 0,
      sharedCardCount: cards.length,
      maxDecks: FREE_MAX_DECKS,
      maxCards: FREE_MAX_CARDS
    });
    if (!plan.allowed) {
      return res.status(429).json({
        error: plan.code === "DECK_QUOTA_EXCEEDED"
          ? `Deck limit reached.`
          : `Card limit reached.`,
        code: plan.code
      });
    }

    // Opening the link again used to make another copy, so a deck could be
    // imported three times over without a word of warning.
    const existing = await findImportedDeck(userId, token);
    if (existing) {
      return res.json({
        deckId: existing.id,
        name: existing.name,
        added: 0,
        total: cards.length,
        alreadyImported: true
      });
    }

    const deckRow = {
      user_id: userId,
      name: await uniqueDeckName(userId, deck.name),
      lang: deck.lang
    };
    const createDeck = (row) => supabaseAdmin
      .from("flashcard_decks")
      .insert(row)
      .select("id, name")
      .single();

    // Remembering the token is worth having but not worth failing an import
    // over, so fall back to a plain deck if the column isn't there yet.
    let { data: newDeck, error: newDeckError } =
      await createDeck({ ...deckRow, imported_from_token: token });
    if (newDeckError) {
      console.warn("[DeckShare] import without token column:", newDeckError.message);
      ({ data: newDeck, error: newDeckError } = await createDeck(deckRow));
    }
    if (newDeckError) throw newDeckError;

    const rows = cards
      .slice(0, plan.take)
      .map(card => ({ ...card, user_id: userId, deck_id: newDeck.id }));
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await supabaseAdmin.from("flashcards").insert(rows.slice(i, i + 500));
      if (error) {
        await supabaseAdmin.from("flashcards").delete().eq("deck_id", newDeck.id);
        await supabaseAdmin.from("flashcard_decks").delete().eq("id", newDeck.id);
        throw error;
      }
    }

    res.json({ deckId: newDeck.id, name: newDeck.name, added: rows.length, total: cards.length });
  } catch (error) {
    console.error("[DeckShare] Import error:", error.message);
    res.status(500).json({ error: "Could not add the deck." });
  }
});

app.post("/api/export-flashcard-deck", extractUser, requireUser, async (req, res) => {
  try {
    if ((await getUserPlan(req.user.id)).effectivePlan !== "pro") {
      return res.status(403).json({ error: "Deck export is a Pro feature.", code: "PRO_FEATURE" });
    }
    const { deckName, words } = req.body || {};

    if (!deckName || !Array.isArray(words)) {
      return res.status(400).json({ error: "deckName and words are required" });
    }

    const items = words
      .map(w => String(w).trim())
      .filter(Boolean);

    if (!items.length) {
      return res.status(400).json({ error: "No characters to export" });
    }

    const safeName =
      deckName
        .toLowerCase()
        .replace(/[^a-z0-9\u0400-\u04ff\u4e00-\u9fff]+/gi, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 50) || "deck";

    const filename = `${safeName}.pdf`;
    const doc = new PDFDocument({ size: "A4", margin: 40 });
    const fontPath = path.join(__dirname, "fonts", "NotoSansSC-Regular.ttf");

    // The native shells can't open a blob: URL — Capacitor hands external URLs
    // to UIApplication.open, which refuses blob: — so the download link did
    // nothing there. Write the PDF out and hand back a plain https URL instead.
    if (req.body?.deliver === "url") {
      const dir = path.join(__dirname, "public", "exports");
      fs.mkdirSync(dir, { recursive: true });

      // Drop anything older than a day so the folder can't grow forever.
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const file of fs.readdirSync(dir)) {
        const full = path.join(dir, file);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
        } catch { /* another request may have cleaned it up already */ }
      }

      const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const outName = `${token}-${filename}`;
      const stream = fs.createWriteStream(path.join(dir, outName));
      doc.pipe(stream);
      drawCharacterGrid(doc, items, fontPath, `Deck: ${deckName}`);
      doc.end();

      stream.on("finish", () => res.json({ url: `/exports/${outName}` }));
      stream.on("error", (error) => {
        console.error("Flashcard deck export write error:", error.message);
        if (!res.headersSent) res.status(500).json({ error: "Could not export deck" });
      });
      return;
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    doc.pipe(res);

    drawCharacterGrid(doc, items, fontPath, `Deck: ${deckName}`);

    doc.end();
  } catch (error) {
    console.error("Flashcard deck export error:", error);
    if (!res.headersSent) {
      res.status(500).json({ error: "Could not export deck" });
    }
  }
});


const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
