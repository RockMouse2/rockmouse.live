/**
 * Email-code sign-in and signed session cookie for rockmouse.live.
 * ────────────────────────────────────────────────────────────────
 * Flow:
 *   1. POST /api/auth/send-code { email, name? }  → emails a 6-digit code.
 *   2. POST /api/auth/verify    { email, code }   → sets the session cookie.
 *   3. GET  /api/auth/me                          → { signedIn, email }.
 *   4. POST /api/auth/sign-out                    → clears the cookies.
 *
 * The session cookie (rm_session) is HttpOnly and signed with HMAC-SHA256
 * using the RM_SESSION_SECRET Worker secret. Its value is
 *   base64url(email) "." expiry-unix-seconds "." base64url(signature)
 * Every Worker that gates on the sign-in (rockmouse-site, and the
 * *.rockmouse.live coaches) must have the SAME RM_SESSION_SECRET and verify
 * the signature and expiry. If the secret is missing, verification fails
 * closed (nobody gets in) rather than open.
 *
 * rm_visitor_email is still set (readable by page JS, for display and
 * pre-filling only). It is NOT trusted by any server check any more.
 *
 * Codes live in D1 (login_codes), hashed, expire after 10 minutes, and
 * allow 5 wrong tries. Sends are rate limited per email and per IP.
 */

export const SESSION_COOKIE = "rm_session";
export const DISPLAY_COOKIE = "rm_visitor_email";
const COOKIE_DOMAIN = "rockmouse.live";
const SESSION_DAYS = 180;
const CODE_TTL_SECONDS = 10 * 60;
const CODE_MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_SECONDS = 60;
const MAX_SENDS_PER_IP_PER_HOUR = 10;

const enc = new TextEncoder();

function b64urlFromBytes(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlFromString(str) {
  return b64urlFromBytes(enc.encode(str));
}
function stringFromB64url(s) {
  const pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64urlFromBytes(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
async function sha256(data) {
  return b64urlFromBytes(await crypto.subtle.digest("SHA-256", enc.encode(data)));
}
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function readCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}
export function normaliseEmail(email) {
  return String(email || "").trim().toLowerCase();
}
export function isValidEmail(email) {
  return typeof email === "string" && email.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export async function makeSessionCookieValue(env, email, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!env.RM_SESSION_SECRET) throw new Error("RM_SESSION_SECRET not configured");
  const exp = nowSeconds + SESSION_DAYS * 86400;
  const payload = `${b64urlFromString(email)}.${exp}`;
  return `${payload}.${await hmac(env.RM_SESSION_SECRET, payload)}`;
}

/** Returns { email } for a valid, unexpired, correctly signed cookie, else null. */
export async function getSession(request, env, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!env.RM_SESSION_SECRET) return null;
  const raw = readCookie(request, SESSION_COOKIE);
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 3) return null;
  const [emailPart, expPart, sig] = parts;
  if (!/^\d{1,12}$/.test(expPart)) return null;
  const expected = await hmac(env.RM_SESSION_SECRET, `${emailPart}.${expPart}`);
  if (!safeEqual(sig, expected)) return null;
  if (Number(expPart) < nowSeconds) return null;
  let email;
  try { email = stringFromB64url(emailPart); } catch { return null; }
  return isValidEmail(email) ? { email } : null;
}

function sessionCookies(sessionValue, email) {
  const maxAge = SESSION_DAYS * 86400;
  return [
    `${SESSION_COOKIE}=${sessionValue}; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Lax`,
    `${DISPLAY_COOKIE}=${encodeURIComponent(email)}; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=${maxAge}; Secure; SameSite=Lax`
  ];
}
function clearCookies() {
  return [
    `${SESSION_COOKIE}=; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`,
    `${DISPLAY_COOKIE}=; Domain=${COOKIE_DOMAIN}; Path=/; Max-Age=0; Secure; SameSite=Lax`
  ];
}

function jsonResponse(body, status = 200, cookies = []) {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(JSON.stringify(body), { status, headers });
}

async function ensureTables(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS login_codes (
      email TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      sent_at INTEGER NOT NULL,
      name TEXT
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS login_code_sends (
      ip TEXT NOT NULL,
      sent_at INTEGER NOT NULL
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_login_code_sends_ip ON login_code_sends(ip, sent_at)`)
  ]);
}

function randomCode() {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1000000;
  return String(n).padStart(6, "0");
}

async function sendCodeEmail(env, email, code) {
  if (!env.RESEND_API_KEY) return { ok: false, detail: "email not configured" };
  const from = env.LOGIN_FROM || "RockMouse Labs <no-reply@rockmouse.live>";
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.RESEND_API_KEY },
    body: JSON.stringify({
      from,
      to: [email],
      subject: `Your RockMouse Labs sign-in code: ${code}`,
      text: [
        `Your sign-in code for the RockMouse Labs AI agents is ${code}.`,
        "",
        "It works for 10 minutes. If you didn't ask for it, you can ignore this email."
      ].join("\n")
    })
  });
  if (!res.ok) return { ok: false, status: res.status, detail: (await res.text().catch(() => "")).slice(0, 300) };
  return { ok: true };
}

export async function handleSendCode(request, env) {
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
  if (!env.rockmouse_logins || !env.RM_SESSION_SECRET) return jsonResponse({ error: "Sign-in is not configured" }, 500);
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON body" }, 400); }
  const email = normaliseEmail(body && body.email);
  const name = String((body && body.name) || "").trim().slice(0, 200) || null;
  if (!isValidEmail(email)) return jsonResponse({ error: "Please enter a valid email address." }, 400);

  const db = env.rockmouse_logins;
  await ensureTables(db);
  const now = Math.floor(Date.now() / 1000);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";

  const existing = await db.prepare("SELECT sent_at FROM login_codes WHERE email = ?").bind(email).first();
  if (existing && now - existing.sent_at < RESEND_COOLDOWN_SECONDS) {
    return jsonResponse({ error: "A code was just sent. Please wait a minute before asking for another." }, 429);
  }
  const recent = await db.prepare("SELECT COUNT(*) AS n FROM login_code_sends WHERE ip = ? AND sent_at > ?").bind(ip, now - 3600).first();
  if (recent && recent.n >= MAX_SENDS_PER_IP_PER_HOUR) {
    return jsonResponse({ error: "Too many codes requested. Please try again later." }, 429);
  }

  const code = randomCode();
  const codeHash = await sha256(`${env.RM_SESSION_SECRET}|${email}|${code}`);
  await db.batch([
    db.prepare(`INSERT INTO login_codes (email, code_hash, expires_at, attempts, sent_at, name)
                VALUES (?, ?, ?, 0, ?, ?)
                ON CONFLICT(email) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at,
                  attempts = 0, sent_at = excluded.sent_at, name = excluded.name`)
      .bind(email, codeHash, now + CODE_TTL_SECONDS, now, name),
    db.prepare("INSERT INTO login_code_sends (ip, sent_at) VALUES (?, ?)").bind(ip, now),
    db.prepare("DELETE FROM login_code_sends WHERE sent_at < ?").bind(now - 86400)
  ]);

  const sent = await sendCodeEmail(env, email, code);
  if (!sent.ok) {
    console.warn("Code email failed:", JSON.stringify(sent));
    return jsonResponse({ error: "We couldn't send the code just now. Please try again shortly." }, 502);
  }
  return jsonResponse({ ok: true });
}

export async function handleVerifyCode(request, env, onSignedIn) {
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
  if (!env.rockmouse_logins || !env.RM_SESSION_SECRET) return jsonResponse({ error: "Sign-in is not configured" }, 500);
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON body" }, 400); }
  const email = normaliseEmail(body && body.email);
  const code = String((body && body.code) || "").replace(/\s+/g, "");
  if (!isValidEmail(email) || !/^\d{6}$/.test(code)) return jsonResponse({ error: "Enter the 6-digit code from the email." }, 400);

  const db = env.rockmouse_logins;
  await ensureTables(db);
  const now = Math.floor(Date.now() / 1000);
  const row = await db.prepare("SELECT code_hash, expires_at, attempts, name FROM login_codes WHERE email = ?").bind(email).first();
  if (!row || row.expires_at < now || row.attempts >= CODE_MAX_ATTEMPTS) {
    if (row) await db.prepare("DELETE FROM login_codes WHERE email = ?").bind(email).run();
    return jsonResponse({ error: "That code has expired. Please ask for a new one." }, 400);
  }
  const codeHash = await sha256(`${env.RM_SESSION_SECRET}|${email}|${code}`);
  if (!safeEqual(codeHash, row.code_hash)) {
    await db.prepare("UPDATE login_codes SET attempts = attempts + 1 WHERE email = ?").bind(email).run();
    const left = CODE_MAX_ATTEMPTS - row.attempts - 1;
    return jsonResponse({ error: left > 0 ? "That code isn't right. Please check the email and try again." : "Too many wrong tries. Please ask for a new code." }, 400);
  }
  await db.prepare("DELETE FROM login_codes WHERE email = ?").bind(email).run();

  if (onSignedIn) {
    try { await onSignedIn({ email, name: row.name, userAgent: (request.headers.get("User-Agent") || "").slice(0, 400), origin: request.headers.get("Origin") || "" }); }
    catch (err) { console.warn("onSignedIn failed:", err); }
  }
  const value = await makeSessionCookieValue(env, email, now);
  return jsonResponse({ ok: true, email }, 200, sessionCookies(value, email));
}

export async function handleMe(request, env) {
  const s = await getSession(request, env);
  return jsonResponse(s ? { signedIn: true, email: s.email } : { signedIn: false });
}

export function handleSignOut() {
  return jsonResponse({ ok: true }, 200, clearCookies());
}
