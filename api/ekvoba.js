// Vercel Serverless Security Proxy for EKVOBA
// Keeps GOOGLE_SCRIPT_URL, GOOGLE_CLIENT_ID, and APPS_SCRIPT_SECRET completely hidden from the browser.

const ALLOWED_GET_ACTIONS = new Set(["publicConfig", "getGallery", "authConfig"]);
const ALLOWED_POST_ACTIONS = new Set([
  "register",
  "adminLogin",
  "getAdminData",
  "saveSettings",
  "deleteMember",
  "addPhysicalMember",
  "uploadGalleryImage",
  "uploadAnnouncementImage",
  "toggleGalleryItem",
  "moveGalleryItem",
  "deleteGalleryItem",
  "sendBulkEmail",
  "addModerator",
  "removeModerator"
]);

// Best-effort in-memory IP rate limit per warm serverless container
const rateBuckets = new Map();

function checkRateLimit(ip, bucketKey, maxRequests, windowMs) {
  const now = Date.now();
  const key = ip + ":" + bucketKey;
  const entry = rateBuckets.get(key);
  if (!entry || now > entry.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= maxRequests) {
    return false;
  }
  entry.count++;
  return true;
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length > 0) {
    return fwd.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // Same-origin GET or server check
  const host = req.headers.host || "";
  try {
    const parsed = new URL(origin);
    if (parsed.host === host) return true;
    const allowedHosts = [
      "ekvob.vercel.app",
      "www.ekvob.vercel.app",
      "localhost",
      "127.0.0.1"
    ];
    return allowedHosts.includes(parsed.hostname);
  } catch {
    return false;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (!isAllowedOrigin(req)) {
    return res.status(403).json({ status: "error", message: "Forbidden origin." });
  }

  const scriptUrl = process.env.GOOGLE_SCRIPT_URL;
  const sharedSecret = process.env.APPS_SCRIPT_SECRET || "";
  const googleClientId = process.env.GOOGLE_CLIENT_ID || "";

  if (!scriptUrl) {
    return res.status(500).json({ status: "error", message: "Server proxy is not configured." });
  }

  const ip = getClientIp(req);

  if (req.method === "GET") {
    if (!checkRateLimit(ip, "get", 60, 60_000)) {
      return res.status(429).json({ status: "error", message: "Too many requests. Please slow down." });
    }

    const action = String(req.query?.action || "publicConfig");
    if (!ALLOWED_GET_ACTIONS.has(action)) {
      return res.status(400).json({ status: "error", message: "Invalid action." });
    }

    if (action === "authConfig") {
      return res.status(200).json({ status: "success", clientId: googleClientId });
    }

    try {
      const target = new URL(scriptUrl);
      if (action === "getGallery") {
        target.searchParams.set("action", "getGallery");
      }
      if (sharedSecret) {
        target.searchParams.set("serverSecret", sharedSecret);
      }

      const upstream = await fetch(target.toString(), { method: "GET", redirect: "follow" });
      const text = await upstream.text();
      const data = JSON.parse(text);
      return res.status(200).json(data);
    } catch {
      return res.status(502).json({ status: "error", message: "Upstream service error." });
    }
  }

  if (req.method === "POST") {
    let body = req.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body || "{}");
      } catch {
        return res.status(400).json({ status: "error", message: "Invalid JSON payload." });
      }
    }
    if (!body || typeof body !== "object") {
      return res.status(400).json({ status: "error", message: "Invalid request body." });
    }

    const action = String(body.action || "register");
    if (!ALLOWED_POST_ACTIONS.has(action)) {
      return res.status(400).json({ status: "error", message: "Invalid action." });
    }

    // Tighter rate limits for registration and admin login
    if (action === "register" && !checkRateLimit(ip, "register", 6, 60_000)) {
      return res.status(429).json({ status: "error", message: "Too many registration attempts. Please wait a minute." });
    }
    if (action === "adminLogin" && !checkRateLimit(ip, "login", 10, 60_000)) {
      return res.status(429).json({ status: "error", message: "Too many login attempts. Please wait a minute." });
    }
    if (!checkRateLimit(ip, "post", 40, 60_000)) {
      return res.status(429).json({ status: "error", message: "Rate limit exceeded." });
    }

    // Honeypot check for public registration
    if (action === "register" && body.website_hp) {
      return res.status(200).json({ status: "success" });
    }

    try {
      const forwardPayload = Object.assign({}, body);
      if (action === "register") {
        delete forwardPayload.action;
        delete forwardPayload.website_hp;
      }
      if (sharedSecret) {
        forwardPayload.serverSecret = sharedSecret;
      }

      const upstream = await fetch(scriptUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(forwardPayload),
        redirect: "follow"
      });
      const text = await upstream.text();
      const data = JSON.parse(text);
      return res.status(200).json(data);
    } catch {
      return res.status(502).json({ status: "error", message: "Upstream service error." });
    }
  }

  return res.status(405).json({ status: "error", message: "Method not allowed." });
}
