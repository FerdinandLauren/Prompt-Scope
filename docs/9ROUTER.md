# Running PromptScope on 9Router free models

[9Router](https://github.com/decolua/9router) is a local OpenAI-compatible
router. It exposes many providers behind one endpoint at
`http://localhost:20128/v1`, including **OpenCode Free** models under the `oc/`
namespace. PromptScope already has an OpenAI-compatible adapter, so 9Router is a
first-class provider (`router9`) rather than a separate code path.

Only `oc/` ids are offered or selected automatically. A paid model is never used
as an automatic fallback, and a non-`oc/` value in `ROUTER9_MODEL` or in the
Settings model field is replaced by the free default.

---

## 1. Install and run 9Router

Requires Node.js 20+.

```powershell
npm install -g 9router
9router
```

The dashboard opens at <http://localhost:20128/dashboard>. In the dashboard:

1. Open **Providers**.
2. Connect **OpenCode Free** (no login required).
3. Open the endpoint/API-key settings and copy the generated key (`sk-...`).
   The gateway requires it even though the upstream free provider does not.

The OpenAI-compatible API is then at `http://localhost:20128/v1`.

Verify it before touching PromptScope:

```powershell
$env:ROUTER_KEY = "sk-..."   # paste the key from the dashboard
curl.exe http://localhost:20128/v1/models -H "Authorization: Bearer $env:ROUTER_KEY"
```

A JSON body with a `data` array means the gateway is up. If the command fails,
PromptScope cannot connect either — fix 9Router first.

> Free-tier availability changes. The model list is live data, not a promise:
> re-check it with the command above or with `POST /api/ai/models`.

---

## 2. Configure PromptScope

Add the values to `.env.local` (never commit it):

```dotenv
ROUTER9_API_KEY=sk-...
ROUTER9_BASE_URL=http://localhost:20128/v1
ROUTER9_MODEL=oc/deepseek-v4.1-flash-free
```

`ROUTER9_MODEL` is optional and defaults to `oc/deepseek-v4.1-flash-free`.
`ROUTER9_BASE_URL` defaults to the same local URL. Plain HTTP is accepted only
for a localhost gateway; a remote gateway must use HTTPS.

Then restart the dev server or the production build. Environment variables are
read at request time by the route handlers, but a restart is the simplest way to
be certain a new key is picked up.

### Configure it from the UI instead

Open **Settings → AI Providers & Models → 9Router (OpenCode Free)** and paste the
key. Keys default to `sessionStorage`; tick **Remember this key on this device**
to keep it in `localStorage`. The same panel lets you change the model and base
URL and run **Test connection**.

The provider is appended last in the default routing order, so existing Gemini
and Vikey behaviour is unchanged. Use **Preferred provider** or the fallback
order controls to put 9Router first.

---

## 3. Discover free models

```powershell
curl.exe -X POST http://localhost:3000/api/ai/models `
  -H "Content-Type: application/json" `
  -d '{\"provider\":\"router9\"}'
```

The response contains `{ provider, source, models }`. Only `oc/` ids are
returned; the full 9Router catalogue also contains paid providers, which are
filtered out. Context windows and output limits are read from the gateway's
`capabilities` object when it reports them.

### Verified free models

Measured against a running 9Router instance on 2026-12-02. Availability can
change; the live model list is authoritative.

| Model | Notes |
| --- | --- |
| `oc/deepseek-v4.1-flash-free` | Default. JSON-schema structured output and streaming verified. |
| `oc/hy4-flash-free` | JSON-schema structured output verified. |
| `oc/mimo-v2.6-flash-free` | JSON-schema structured output verified. |
| `oc/big-pickle` | Reasoning model; needs a generous output budget. |
| `oc/seaglass-alpha-free` | Reasoning model; needs a generous output budget. |
| `oc/iceman-free` | Plain completion verified. |
| `oc/flint-40b-free` | Plain completion verified. |
| `oc/nemotron-3.5-super-vl-free` | Vision-capable; plain completion verified. |
| `oc/nemotron-3.5-lightning-free` | Plain completion verified. |

Observed unavailable on that instance (do not rely on them):
`oc/muse-spark-1.2-contributor-free`, `oc/muse-spark-1.3-contributor-free`,
`oc/union-alpha` (upstream "Model is unavailable") and `oc/jev-1.13-free`
("Model does not support this protocol"). They remain in `/v1/models`; a
catalogue entry is not a guarantee that a model will answer. If the selected
free model answers "Model is unavailable", the router tries the next free model
from the same provider before reporting an error.

---

## 4. Run the app

```powershell
# Terminal 1 — 9Router
9router

# Terminal 2 — PromptScope
npm install
npm run dev
```

Open <http://localhost:3000>, go to **Settings → AI Providers & Models**, set
9Router as preferred (or move it to the top of the fallback order), click
**Test connection**, then run a discovery, generation or analysis task. The
usage table records the provider and model that served each request.

If 9Router is unreachable, the request fails with a clear provider error and the
rest of the app keeps working. Demo Mode is unaffected.

### Token thrift

The free tier is metered per token, and reasoning models spend most of their
budget before writing an answer. PromptScope therefore:

- **Caches live evaluations for 30 minutes.** The key is a SHA-256 of the
  prompt plus category, rubric, provider and model. Repeating an identical
  Analyze returns instantly and is labelled `cached result` in the UI;
  changing the prompt or the model recomputes. The cache lives in the server
  process, so it resets on restart and is not shared between instances.
- **Shares one provider call** when identical analyses arrive at the same time.
- **Caps field lengths in the prompt** (summary 60 words, each explanation 35,
  at most 3 strengths / 4 weaknesses / 4 recommendations). The Zod limits stay
  generous, so a model that ignores the cap is displayed rather than rejected.
- **Records tokens from failed attempts** when the gateway reports them, so
  `/api/ai/usage` shows wasted spend instead of counting it as zero.

---

## 5. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `network` / "could not be reached" | 9Router is not running, or the base URL is wrong. Start it with `9router`; the URL must end in `/v1`. |
| `invalid_api_key` | The key is missing or stale. Copy it again from the dashboard and restart. |
| 404 on `/chat/completions` | `ROUTER9_BASE_URL` points at the dashboard root. Use `http://localhost:20128/v1`. |
| `invalid_request` with "Model is unavailable" | The gateway lists the model but cannot serve it. The router tries the next free model; pick another `oc/` id if every fallback fails. |
| `invalid_response` / truncated JSON | Free reasoning models spend hidden tokens before answering, and the gateway counts them against `max_tokens`. Long-form tasks (generate, analyze, improve) get a 24576-token budget capped at 32768; short tasks get double their caller budget. If a model still truncates, switch to one that reasons less. |
| `timeout` on Builder or Analyzer | Those tasks get a five-minute ceiling on 9Router because free models reason first. If five minutes elapse the request stops there instead of starting another round. Try a non-reasoning `oc/` model for faster answers. |
| `invalid_request` mentioning `response_format` | The model rejects JSON-schema mode; the adapter retries once without it and still validates with Zod. |
| `rate_limit` | The free tier is rate-limited. The router can switch provider when fallback is enabled; otherwise wait and retry. |
| No models in the picker | `POST /api/ai/models` failed. The documented free models remain available from the provider's static list. Check the server log for the redacted detail. |

---

## 6. Security notes

- The API key lives in the server environment or in this browser's storage. It
  is sent only to PromptScope's own `/api/ai/*` routes, never returned to the
  browser and never written to a log.
- Dynamic discovery filters to `oc/`; a paid model cannot be selected by
  editing the model list.
- `.env.local` is gitignored. Never put a real key in `.env.example`, the
  README, a commit or a browser request.
- Do not paste OAuth tokens or session cookies from 9Router into this project.
  The gateway key is the only credential PromptScope needs.
