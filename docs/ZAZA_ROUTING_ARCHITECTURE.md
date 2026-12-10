# ZAZA Routing & Multi-Provider Cloud Architecture

## Overview

ZAZA processes user commands through a low-latency, fault-tolerant pipeline designed to minimize token usage, avoid single-provider outages, and maintain conversational context:

```
User Command
   │
   ▼
[1. FastPath (0-Token)] ──(Match)──▶ Direct Local Execution ─▶ Telemetry
   │ (No Match)
   ▼
[2. Semantic Router]
   ├─ Context Override (short pronoun commands + audio history -> system_cli)
   └─ Embedding Cosine Similarity (gemini-embedding-001) + Keyword Fallback -> Top-K Tools
   │
   ▼
[3. Multi-Provider Cloud Ladder + Circuit Breaker]
   ├─ Groq Primary:    openai/gpt-oss-120b      (5500ms timeout)
   ├─ Groq Fallback:   llama-3.3-70b-versatile  (5500ms timeout)
   ├─ Google Fallback: gemini-flash-lite-latest (5500ms timeout)
   └─ Google Fallback: gemini-3.1-flash-lite    (5500ms timeout)
   │
   ▼
[4. Telemetry & Memory]
   └─ logRequestTelemetry({ model_used, tokens, latency_ms, route_type })
```

## Components

### 1. FastPath (`server/ai/fastPath.js`)
- Handles deterministic, high-frequency commands (greetings, simple media/system shortcuts) with **0 LLM tokens**.

### 2. Semantic Router (`server/ai/semanticRouter.js`)
- **Context Override**: Short pronoun-dependent commands (e.g., `"شغله"`, `"افتحه"`, `"رجعه"`, `"اقفله"`) inspect `recentHistory`. If the previous turn was audio/volume related (`اكتم الصوت`, `وطي الصوت`, etc.), the router immediately selects `system_cli` instead of `youtube`.
- **Vector + Keyword Routing**: Uses `gemini-embedding-001` against cached tool vectors (`server/data/tool-vectors.json`) to narrow down to Top-3 (simple) or Top-4 (composite) tools.

### 3. Multi-Provider Cloud Ladder & Circuit Breaker (`server/ai/llmClient.js` & `server/ai/agent.js`)
- **In-Memory Health Map (`modelHealthMap`)**: Tracks `{ consecutiveFailures, cooldownUntil, lastError }` per model.
- **Circuit Breaker**: Two consecutive failures due to `Timeout`, `503`, or `429` trip the breaker for **5 minutes** (`300,000ms`). Tripped models are skipped in `0ms` until the cooldown expires, at which point they are automatically re-tested.
- **Accurate Logging**: Fallback logs and Socket.IO `ai_quota_status` events report the exact failed provider/model and the actual next provider/model.

### 4. Fuzzy File Search (`server/ai/tools/officeFileTools.js`)
- `findBestTokenMatch` normalizes Arabic alef hamza (`أ/إ/آ` -> `ا`), `ة` -> `ه`, `ى` -> `ي`, and matches tokens regardless of word order across `Desktop` and `Downloads` (e.g., `"مطعم 2025"` or `"مطاعم 2025"` -> `"2025 مطاعم.pdf"`).

### 5. Telemetry (`server/ai/memoryStore.js`)
- `logRequestTelemetry` records `model_used` and actual token usage for the model that successfully completed the request.
