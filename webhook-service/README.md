# GetSome Communications — Quo callback webhook

This service receives signed Quo webhook events and creates a Quo task when:
- a call is missed; or
- a completed AI call summary contains likely callback, follow-up, pricing, sales, or lead intent.

It does **not** change live call routing and does **not** send automated SMS.

## Render deployment

Create a new **Web Service** from this repository:
- Root Directory: `webhook-service`
- Runtime: Node
- Build Command: `npm install`
- Start Command: `npm start`

Set these environment variables in Render:
- `QUO_API_KEY`: a fresh Quo API key (never place it in GitHub or chat)
- `SETUP_TOKEN`: a long random secret used only to authorize one-time webhook setup
- `PUBLIC_BASE_URL`: the deployed service URL, e.g. `https://your-service.onrender.com`
- `QUO_PHONE_NUMBER_ID`: `PNem3A7Aui`

After deployment, call `POST /setup-webhook` with header `Authorization: Bearer <SETUP_TOKEN>`. Copy the returned signing secret immediately and add it to Render as `QUO_WEBHOOK_SECRET`. Restart the service. Do not share either secret in chat.

Health check: `GET /health`

Webhook endpoint: `POST /webhooks/quo`

## Important limitations

- Quo's webhook deliveries are at-least-once. This first version deduplicates in process memory; a service restart clears that short-lived cache. Add persistent storage before relying on it for high-volume production.
- Call summaries/transcripts are only available when the Quo plan and recording/transcription settings support them. Missed-call events still create a task.
- A task is only created when the summary contains callback/follow-up intent. Review the event delivery log and test with a real consenting test call before relying on this for customers.
- The webhook cannot force Quo's live AI agent to ask for a callback number during the call. It creates follow-up work from available post-call events.
