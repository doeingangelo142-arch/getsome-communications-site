import http from "node:http";
import crypto from "node:crypto";

const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.QUO_API_KEY;
const WEBHOOK_SECRET = process.env.QUO_WEBHOOK_SECRET;
const SETUP_TOKEN = process.env.SETUP_TOKEN;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL;
const PHONE_NUMBER_ID = process.env.QUO_PHONE_NUMBER_ID || "PNem3A7Aui";
const API_VERSION = "2026-03-30";
const seen = new Map();

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
function safeEqual(a, b) {
  const aa = Buffer.from(a || "");
  const bb = Buffer.from(b || "");
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function verifyStandardWebhook(raw, headers) {
  if (!WEBHOOK_SECRET) return false;
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signature = headers["webhook-signature"];
  if (!id || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const secret = WEBHOOK_SECRET.replace(/^whsec_/, "");
  const key = Buffer.from(secret, "base64");
  const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`), raw]);
  const digest = crypto.createHmac("sha256", key).update(signed).digest("base64");
  return signature.split(" ").some(part => {
    const [version, value] = part.split(",");
    return version === "v1" && safeEqual(value, digest);
  });
}
async function quoRequest(path, options = {}) {
  const response = await fetch(`https://api.quo.com${path}`, {
    ...options,
    headers: {
      Authorization: API_KEY,
      "Quo-Api-Version": API_VERSION,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  if (!response.ok) throw new Error(`Quo API ${response.status}: ${JSON.stringify(data).slice(0, 1200)}`);
  return data;
}
function eventResource(payload) {
  return payload?.data?.resource || payload?.data?.object || payload?.data?.data || {};
}
function shouldCreateSummaryTask(resource) {
  const text = [
    ...(Array.isArray(resource.summary) ? resource.summary : [resource.summary || ""]),
    ...(Array.isArray(resource.nextSteps) ? resource.nextSteps : [resource.nextSteps || ""])
  ].join(" ").toLowerCase();
  return /callback|call back|follow.?up|contact (me|them|customer)|interested|quote|pricing|price|new customer|lead|sales|service inquiry/.test(text);
}
async function alreadyHandled(eventId) {
  if (!eventId) return false;
  if (seen.has(eventId)) return true;
  // Also check recent Quo tasks so webhook retries after a Render restart do not normally duplicate work.
  const result = await quoRequest("/v1/tasks?maxResults=100");
  const tasks = Array.isArray(result?.data) ? result.data : [];
  const found = tasks.some(task => String(task?.description || "").includes(`Quo event: ${eventId}`));
  if (found) seen.set(eventId, Date.now());
  return found;
}
async function createTask({ title, description, activityId, eventId }) {
  if (!API_KEY) throw new Error("QUO_API_KEY is not configured");
  if (await alreadyHandled(eventId)) return { duplicate: true };
  const body = { title, description, activityId };
  const result = await quoRequest("/v1/tasks", { method: "POST", body: JSON.stringify(body) });
  if (eventId) seen.set(eventId, Date.now());
  return result;
}
async function handleEvent(payload) {
  const eventId = payload?.id;
  const type = payload?.type || "";
  const resource = eventResource(payload);
  const callId = resource.callId || resource.id;
  if (type === "call.summary.completed" && callId && shouldCreateSummaryTask(resource)) {
    const summary = Array.isArray(resource.summary) ? resource.summary.join("\n") : String(resource.summary || "No summary supplied.");
    const nextSteps = Array.isArray(resource.nextSteps) ? resource.nextSteps.join("\n") : String(resource.nextSteps || "Confirm callback details and follow up.");
    const result = await createTask({
      title: "Follow up with inbound caller",
      description: `Inbound call flagged for follow-up.\n\nSummary:\n${summary}\n\nNext steps:\n${nextSteps}\n\nQuo event: ${eventId || "unknown"}`,
      activityId: callId,
      eventId
    });
    return { taskCreated: !result?.duplicate, duplicate: Boolean(result?.duplicate), taskId: result?.data?.taskId || result?.taskId || null };
  }
  if (type === "call.missed" && callId) {
    const caller = resource.from || resource.callerNumber || resource.externalNumber || "Caller number not provided";
    const result = await createTask({
      title: "Return missed customer call",
      description: `A call to GetSome Communications was missed. Caller: ${caller}. Review the Quo call and return the call if appropriate.\n\nQuo event: ${eventId || "unknown"}`,
      activityId: callId,
      eventId
    });
    return { taskCreated: !result?.duplicate, duplicate: Boolean(result?.duplicate), taskId: result?.data?.taskId || result?.taskId || null };
  }
  if (eventId) seen.set(eventId, Date.now());
  return { ignored: true, eventType: type };
}

const server = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return json(res, 200, { ok: true, service: "getsome-quo-webhook", configured: { apiKey: Boolean(API_KEY), webhookSecret: Boolean(WEBHOOK_SECRET) } });
  }
  if (req.method === "POST" && req.url === "/setup-webhook") {
    if (!SETUP_TOKEN || !safeEqual(req.headers.authorization || "", `Bearer ${SETUP_TOKEN}`)) {
      return json(res, 401, { error: "Unauthorized" });
    }
    if (!API_KEY || !PUBLIC_BASE_URL) return json(res, 400, { error: "Set QUO_API_KEY and PUBLIC_BASE_URL in Render first." });
    try {
      const result = await quoRequest("/webhooks", {
        method: "POST",
        body: JSON.stringify({
          url: `${PUBLIC_BASE_URL.replace(/\/$/, "")}/webhooks/quo`,
          events: ["call.missed", "call.summary.completed"],
          resourceIds: [PHONE_NUMBER_ID],
          status: "enabled",
          label: "GetSome Communications callback follow-up"
        })
      });
      const item = result?.data || result;
      return json(res, 201, {
        webhookId: item?.id || item?.webhookId || null,
        signingSecret: item?.key || item?.signingSecret || null,
        message: "Copy signingSecret now. Add it to Render as QUO_WEBHOOK_SECRET, then restart the service. Do not share it in chat."
      });
    } catch (error) {
      return json(res, 502, { error: error.message });
    }
  }
  if (req.method === "POST" && req.url === "/webhooks/quo") {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) return json(res, 413, { error: "Payload too large" });
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    if (!verifyStandardWebhook(raw, req.headers)) return json(res, 401, { error: "Invalid webhook signature" });
    let payload;
    try { payload = JSON.parse(raw.toString("utf8")); } catch { return json(res, 400, { error: "Invalid JSON" }); }
    try {
      const result = await handleEvent(payload);
      return json(res, 200, { received: true, ...result });
    } catch (error) {
      console.error("Webhook processing failed:", error.message);
      return json(res, 500, { error: "Processing failed; Quo may retry delivery." });
    }
  }
  return json(res, 404, { error: "Not found" });
});

server.listen(PORT, () => console.log(`GetSome Quo webhook listening on ${PORT}`));
