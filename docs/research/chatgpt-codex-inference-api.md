# ChatGPT/Codex inference API behind Pi's `openai-codex` provider

Research for [#4](https://github.com/AviKKi/morph0/issues/4). Read on 2 December 2026.

**Sources, pinned:**

- Pi: [`earendil-works/pi@8a2fe6a`](https://github.com/earendil-works/pi/tree/8a2fe6a6d6a86f1524079755e3698d012176e841) (main, 1 December 2026). Pi links below point at this commit.
- OpenAI Codex: [`openai/codex@be972c1`](https://github.com/openai/codex/tree/be972c162ca343a90c279c800cf044b874d04914) (main, 1 December 2026). Codex links below point at this commit.
- RFC 8252, Android source docs (cached apps freezer), Chrome's Local Network Access post.

No live login or request was made. Every **Verified** item is read straight from the linked source line. Items marked **Inference** are my reading and still need a device test. No real tokens appear here; the JSON is illustrative.


## Answer in brief

1. After login, Pi's `openai-codex` provider sends a stateless **Responses API** request to `POST https://chatgpt.com/backend-api/codex/responses`. It authenticates with `Authorization: Bearer <access JWT>` plus `chatgpt-account-id` taken from the JWT, sends `originator`, and sets `store: false`. The response is a **standard Responses SSE stream**. Pi prefers a **WebSocket** to the same URL and falls back to SSE.
2. Tool calls, encrypted reasoning, reasoning effort and reasoning summaries all use ordinary Responses API fields. A Kotlin client that speaks the public Responses API needs only a few backend-specific changes: the URL, the account header, `store:false` with `include:["reasoning.encrypted_content"]`, and the 429 body shape.
3. Pi hard-codes its model list. The backend exposes `GET /backend-api/codex/models?client_version=…`, which OpenAI's own client uses.
4. Refresh is a plain `refresh_token` grant against `https://auth.openai.com/oauth/token`. Pi refreshes when less than 5 minutes remain, under a lock. Codex also refreshes on a 401, and treats `refresh_token_expired`, `refresh_token_reused` and `refresh_token_invalidated` as "sign in again".
5. **For Android, use the device-code flow, which Pi now ships, rather than the localhost:1455 loopback.** Loopback from Custom Tabs *probably* reaches an in-app server, but Android 14+ freezes a backgrounded app after 10 s and kills its TCP sockets. Two more problems: OpenAI's own client has moved its redirect to `127.0.0.1` with a fallback port, and Pi itself now treats `openai-codex` as superseded by a newer "Sign in with ChatGPT" flow. See §9 and §10.

## 1. Endpoint and transport

| Fact | Source |
|---|---|
| Provider `openai-codex`, base URL `https://chatgpt.com/backend-api`, wire API `openai-codex-responses`, OAuth-only auth | [packages/ai/src/providers/openai-codex.ts#L7-L21](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/providers/openai-codex.ts#L7-L21) |
| The SSE URL resolves to `<base>/codex/responses`, and the WebSocket URL is the same with `wss:` | [packages/ai/src/api/openai-codex-responses.ts#L673-L686](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L673-L686) |
| OpenAI's constant `CHATGPT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex"` | [codex-rs/model-provider-info/src/lib.rs#L88](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/model-provider-info/src/lib.rs#L88) |
| Transport `auto` tries the WebSocket first and falls back to SSE for the rest of the session if the socket fails before any event arrives | [packages/ai/src/api/openai-codex-responses.ts#L313-L393](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L313-L393) |
| The SSE body may be zstd-compressed (`content-encoding: zstd`). The WebSocket sends plain JSON frames `{"type":"response.create", ...body}` | [packages/ai/src/api/openai-codex-responses.ts#L395-L402](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L395-L402), [#L1569](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L1569) |
| WebSocket beta header `OpenAI-Beta: responses_websockets=2026-02-06`. The server closes sockets at 60 min, so Pi reconnects after 45 min and drops idle sockets after 5 min | [packages/ai/src/api/openai-codex-responses.ts#L883-L887](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L883-L887) |
| The WebSocket reuses the connection-scoped `previous_response_id` and sends only the delta input. On `previous_response_not_found` Pi retries once with full context | [packages/ai/src/api/openai-codex-responses.ts#L1544-L1549](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L1544-L1549), [#L356-L367](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L356-L367) |

**Inference:** SSE alone is enough for Morph0 v1. The WebSocket only saves bandwidth and helps prompt-cache reuse, and adds pooling, a 60-minute cap and fallback logic.

## 2. Required headers

Verified from `buildBaseCodexHeaders` / `buildSSEHeaders` / `buildWebSocketHeaders` ([packages/ai/src/api/openai-codex-responses.ts#L1664-L1726](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L1664-L1726)) and the identity defaults ([packages/ai/src/api/openai-codex-responses.ts#L292-L293](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L292-L293), [packages/ai/src/utils/identity.ts#L141-L143](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/utils/identity.ts#L141-L143)):

| Header | Value | Notes |
|---|---|---|
| `Authorization` | `Bearer <access_token>` | The OAuth access JWT, not an API key |
| `chatgpt-account-id` | `chatgpt_account_id` inside the `https://api.openai.com/auth` claim of the access JWT | Pi fails the request if the claim is missing ([packages/ai/src/utils/identity.ts#L1651-L1662](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/utils/identity.ts#L1651-L1662)). Codex sets the same header (`CHATGPT_ACCOUNT_ID_HEADER`) in [codex-rs/model-provider/src/bearer_auth_provider.rs#L34-L50](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/model-provider/src/bearer_auth_provider.rs#L34-L50) |
| `originator` | `pi` | Pi's comment: "Codex expects an originator on every request; it is not attribution". Codex's own default is `codex_cli_rs` ([codex-rs/login/src/auth/default_client.rs#L42](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/auth/default_client.rs#L42)) |
| `User-Agent` | Pi's identity string | |
| `OpenAI-Beta` | `responses=experimental` (SSE) or `responses_websockets=2026-02-06` (WS) | |
| `accept` / `content-type` | `text/event-stream` / `application/json` | SSE only |
| `session-id`, `x-client-request-id` | the session id, which is also `prompt_cache_key` | Optional; used for cache affinity |

OpenAI's own client also sends optional `x-codex-*` headers: `x-codex-turn-state` (sticky routing), `x-codex-beta-features`, `x-codex-exclude`, `x-codex-exclude-stream-fields` and `x-codex-installation-id` ([codex-rs/core/src/client.rs#L173-L177](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/core/src/client.rs#L173-L177), [#L2983-L3020](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/core/src/client.rs#L2983-L3020)). Pi sends none of them, so the backend does not require them.

## 3. Request body

`buildRequestBody` ([packages/ai/src/api/openai-codex-responses.ts#L562-L632](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L562-L632)):

```json
{
  "model": "gpt-6.2-sol",
  "store": false,
  "stream": true,
  "input": [ { "type": "message", "role": "developer", "content": "…system prompt…" }, "…" ],
  "text": { "verbosity": "low" },
  "include": ["reasoning.encrypted_content"],
  "prompt_cache_key": "<session id>",
  "tool_choice": "auto",
  "parallel_tool_calls": true,
  "tools": [ { "type": "function", "name": "…", "description": "…", "parameters": { }, "strict": false } ],
  "reasoning": { "effort": "medium", "summary": "auto" },
  "max_output_tokens": 128000
}
```

- `store` **must** be `false`. Pi's comment says the backend rejects `true` with "Store must be set to false" ([packages/ai/src/api/openai-codex-responses.ts#L1546-L1547](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L1546-L1547)). So the conversation is stateless: each request replays the full history, including the encrypted reasoning items returned earlier.
- Pi sends the system prompt as a leading `developer` input item, not as top-level `instructions`, for cache reasons ([packages/ai/src/api/openai-codex-responses.ts#L574-L577](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L574-L577)).
- `max_output_tokens` has a floor of 16 ([packages/ai/src/api/openai-codex-responses.ts#L58-L59](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L58-L59), [#L605-L607](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L605-L607)). Other optional fields are `temperature` and `service_tier` (`flex`/`priority`).

## 4. Streaming events

Pi parses SSE `data:` lines as JSON and ignores `[DONE]` ([packages/ai/src/api/openai-codex-responses.ts#L831-L877](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L831-L877)). Codex-specific mapping ([packages/ai/src/api/openai-codex-responses.ts#L775-L820](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L775-L820)):

- `error` → throws `CodexApiError` with `code` / `message`, which may be top-level or nested under `error`.
- `response.failed` → throws with `response.error.{code,message}`.
- `response.done`, `response.completed` and `response.incomplete` all end the stream and are normalised to `response.completed`. `response.end_turn` is kept when present.

Everything else is the standard Responses event set, handled in [packages/ai/src/api/openai-responses-shared.ts#L716-L846](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-responses-shared.ts#L716-L846): `response.created`, `response.output_item.added`, `response.output_item.done`, `response.output_text.delta`, `response.refusal.delta`, `response.reasoning_summary_text.delta`, `response.reasoning_summary_part.done`, `response.reasoning_text.delta`, `response.function_call_arguments.delta|done` and `response.custom_tool_call_input.delta|done`. Pi treats a stream that ends without a terminal event as an error, and rejects tool calls whose `output_item.done` never arrived ([packages/ai/src/api/openai-responses-shared.ts#L849-L863](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-responses-shared.ts#L849-L863)).

Codex can also receive a `codex.rate_limits` event carrying primary/secondary windows and credits ([codex-rs/codex-api/src/rate_limits.rs#L130-L165](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/codex-api/src/rate_limits.rs#L130-L165)).

## 5. Tool calling

Verified ([packages/ai/src/api/openai-responses-shared.ts#L384-L470](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-responses-shared.ts#L384-L470), [#L495-L530](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-responses-shared.ts#L495-L530)):

- Tools are declared as `{type:"function", name, description, parameters, strict}`. Models with grammar support may also get `{type:"custom", format:{type:"grammar",…}}`.
- The model emits `function_call` output items with `call_id`, `id` (`fc_…`), `name` and `arguments` (a JSON string).
- To return results, append `{type:"function_call_output", call_id, output}` in the next request's `input`. When replaying earlier assistant output, Pi sends each prior `function_call` item with `status:"completed"` (GPT-6.2 drops reasoning on mismatch, `prefix_mismatch`).
- Pi sets `parallel_tool_calls: true`.

## 6. Reasoning effort and summaries

- Effort values are `none | minimal | low | medium | high | xhigh | max`, mapped per model through `thinkingLevelMap` ([packages/ai/src/api/openai-codex-responses.ts#L74-L80](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L74-L80), [#L551-L560](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L551-L560)).
- `reasoning.summary` defaults to `"auto"` (accepted values: `auto|concise|detailed|off|on`). Summaries stream as `response.reasoning_summary_text.delta`.
- Encrypted reasoning comes back through `include:["reasoning.encrypted_content"]`. Pi stores the whole `reasoning` item and replays it verbatim ([packages/ai/src/api/openai-responses-shared.ts#L369-L373](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-responses-shared.ts#L369-L373), [#L793-L806](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-responses-shared.ts#L793-L806)).
- Some models take a mid-conversation `configuration_update` input item instead of a changed `reasoning.effort`, which keeps the cache ([packages/ai/src/api/openai-codex-responses.ts#L542-L549](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L542-L549)). This is an optimisation, so Morph0 can skip it.
- Pi's changelog notes that GPT-6.2 models reject effort `none` and `minimal` ([packages/coding-agent/CHANGELOG.md#L159](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L159)).

## 7. Model IDs and listing

- **Pi hard-codes them** ([packages/ai/catalog/providers/openai-codex.ts#L12-L28](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/catalog/providers/openai-codex.ts#L12-L28)): `gpt-6.2-astra` (272K), `gpt-6.2-sol` (500K, Pi's default), `gpt-6.1-sol`, `gpt-6.1-terra` (500K), `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6-luna`, `gpt-5.6-sol` and `gpt-5.6-terra` (272K). All have `maxTokens` 128000 and accept text and image input. The comment says GPT-5.5 and GPT-5.3 Codex Spark are rejected for ChatGPT accounts, and that the context windows are "the defaults /backend-api/codex/models returns (checked November 2026)".
- **Listing endpoint (OpenAI's client):** `GET <codex base>/models?client_version=<ver>`, with ETag support ([codex-rs/codex-api/src/endpoint/models.rs#L33-L123](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/codex-api/src/endpoint/models.rs#L33-L123)). The response is `{ "models": [ModelInfo] }` ([codex-rs/protocol/src/openai_models.rs#L422-L470](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/protocol/src/openai_models.rs#L422-L470), [#L997-L1003](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/protocol/src/openai_models.rs#L997-L1003)). Useful fields: `slug`, `display_name`, `default_reasoning_level`, `supported_reasoning_levels`, `visibility`, `supports_reasoning_summary_parameter`, `default_reasoning_summary`, `support_verbosity` and `context_window`.
- **Inference:** Morph0 should call `/codex/models` with the same auth headers at login and cache the result, keeping Pi's list as a fallback. Which `client_version` values the backend accepts is not verified.

## 8. Token refresh and expiry

- **Request** ([packages/ai/src/auth/oauth/openai-codex.ts#L167-L185](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L167-L185)): `POST https://auth.openai.com/oauth/token`, form-encoded, with `grant_type=refresh_token`, `refresh_token` and `client_id`. The response must contain `access_token`, `refresh_token` and `expires_in` ([packages/ai/src/auth/oauth/openai-codex.ts#L122-L143](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L122-L143)). The refresh token **rotates**, so persist both tokens atomically. The account id is re-derived from the new JWT ([packages/ai/src/auth/oauth/openai-codex.ts#L317-L330](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L317-L330)).
- Codex sends the same grant as **JSON**, plus an optional `refresh_reason` ([codex-rs/login/src/auth/manager.rs#L1808-L1830](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/auth/manager.rs#L1808-L1830), [codex-rs/login/src/oauth/client.rs#L100-L112](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/oauth/client.rs#L100-L112)). The endpoint therefore accepts both encodings.
- **When to refresh:** Pi refreshes when less than 5 minutes of validity remain. It holds a credential-store lock and re-checks after acquiring it, with a 15 s timeout ([packages/ai/src/auth/resolve.ts#L102-L103](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/resolve.ts#L102-L103), [#L119-L183](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/resolve.ts#L119-L183)). Codex refreshes 5 minutes before the JWT `exp`, every 8 days on schedule, and **reactively on a 401**: it reloads from disk, then refreshes, then gives up ([codex-rs/login/src/auth/manager.rs#L231-L233](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/auth/manager.rs#L231-L233), [#L2039-L2050](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/auth/manager.rs#L2039-L2050), [#L3705-L3723](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/auth/manager.rs#L3705-L3723)). Pi has no 401-retry path in the Codex API.
- **Permanent refresh failures** (Codex): HTTP 401, or `invalid_grant` on a 400, or error code `refresh_token_expired`, `refresh_token_reused` or `refresh_token_invalidated` ([codex-rs/login/src/auth/manager.rs#L1838-L1878](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/auth/manager.rs#L1838-L1878)). All of them mean "sign in again". Anything else counts as transient. Pi's changelog records `refresh_token_invalidated` after a request was cancelled mid-refresh, so **never cancel an in-flight refresh** ([packages/coding-agent/CHANGELOG.md#L740](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L740)).

## 9. Errors and rate limits

- **HTTP errors** ([packages/ai/src/api/openai-codex-responses.ts#L1620-L1645](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L1620-L1645); [codex-rs/codex-api/src/api_bridge.rs#L229-L275](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/codex-api/src/api_bridge.rs#L229-L275), [#L401-L412](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/codex-api/src/api_bridge.rs#L401-L412)): the body is `{"error": {"type"|"code": "...", "message": "...", "plan_type": "plus", "resets_at": <unix seconds>, "limit_window_minutes": n}}`.
  - 429 with `type: "usage_limit_reached"` means the plan limit was hit. Show the `resets_at` time and **do not retry**.
  - `usage_not_included` means the plan has no Codex access.
  - `insufficient_quota`, `credit_balance_exhausted` and `organization_usage_limit_exceeded` mean quota is exhausted.
- **Retry policy (Pi):** retry 429/500/502/503/504 and "overloaded"-type text, unless the text matches terminal quota patterns ([packages/ai/src/api/openai-codex-responses.ts#L118-L132](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L118-L132)). Honour `retry-after-ms` / `retry-after`, capped at 60 s ([packages/ai/src/api/openai-codex-responses.ts#L134-L171](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L134-L171)). Pi's default `maxRetries` is 0.
- **Rate-limit headers (Codex):** `x-codex-primary-used-percent`, `x-codex-primary-window-minutes`, `x-codex-primary-reset-at` and the matching `secondary` set, plus credits and `x-codex-active-limit` / `x-codex-rate-limit-reached-type` / `x-codex-promo-message` ([codex-rs/codex-api/src/rate_limits.rs#L56-L83](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/codex-api/src/rate_limits.rs#L56-L83), [#L182-L189](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/codex-api/src/rate_limits.rs#L182-L189), [codex-rs/codex-api/src/api_bridge.rs#L335](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/codex-api/src/api_bridge.rs#L335)). These can drive a usage meter in Morph0.
- **Errors inside the stream:** `response.failed` with `error.code`, for example `context_length_exceeded`, `rate_limit_exceeded`, `insufficient_quota`, `server_is_overloaded` or `invalid_prompt` ([codex-rs/codex-api/src/sse/responses.rs#L1105-L1223](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/codex-api/src/sse/responses.rs#L1105-L1223) test fixtures; [codex-rs/codex-api/src/error.rs#L106-L190](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/codex-api/src/error.rs#L106-L190)). WebSocket-only codes are `websocket_connection_limit_reached` and `previous_response_not_found` ([packages/ai/src/api/openai-codex-responses.ts#L55-L57](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/api/openai-codex-responses.ts#L55-L57)).

## 10. Login: §20 compared with current source

**§20 still matches Pi's browser flow**, with identical values: client id `app_EMoamEEZ73f0CkXaXp7hrann`, authorize and token URLs, redirect `http://localhost:1455/auth/callback`, scope `openid profile email offline_access`, S256 PKCE, `id_token_add_organizations`, `codex_cli_simplified_flow`, `originator`, a 16-byte hex state, and the account id taken from the `https://api.openai.com/auth` claim ([packages/ai/src/auth/oauth/openai-codex.ts#L22-L35](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L22-L35), [#L289-L315](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L289-L315)). The bind host defaults to `127.0.0.1` and can be overridden with `PI_OAUTH_CALLBACK_HOST` ([packages/ai/src/auth/oauth/openai-codex.ts#L40-L42](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L40-L42)). If port 1455 is taken, Pi falls back to a pasted redirect URL or code ([packages/ai/src/auth/oauth/openai-codex.ts#L364-L396](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L364-L396)).

What §20 is missing or has wrong:

1. **Pi now offers a device-code login** (a "Browser login (default)" or "Device code login (headless)" picker, [packages/ai/src/auth/oauth/openai-codex.ts#L409-L431](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L409-L431)). The steps:
   - `POST https://auth.openai.com/api/accounts/deviceauth/usercode` with `{client_id}` returns `{device_auth_id, user_code, interval}`. A 404 means device login is disabled ([packages/ai/src/auth/oauth/openai-codex.ts#L187-L229](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L187-L229)).
   - The user opens `https://auth.openai.com/codex/device` and enters the code.
   - Poll `POST …/deviceauth/token` with `{device_auth_id, user_code}`. A 403 or 404 means still pending, as does `deviceauth_authorization_pending`; `slow_down` means back off. Polling times out after 15 min. Success returns `{authorization_code, code_verifier}` ([packages/ai/src/auth/oauth/openai-codex.ts#L231-L287](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L231-L287)).
   - Exchange that code with `redirect_uri=https://auth.openai.com/deviceauth/callback` ([packages/ai/src/auth/oauth/openai-codex.ts#L341-L357](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-codex.ts#L341-L357)).

   OpenAI's client does the same ([codex-rs/login/src/device_code_auth.rs#L62-L120](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/device_code_auth.rs#L62-L120), [#L206](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/device_code_auth.rs#L206)). **This flow needs no loopback server and no custom scheme**, which makes it the Android-friendly path.
2. **OpenAI's first-party CLI has moved its redirect to `http://127.0.0.1:<port>/auth/callback`**, with port 1455 and a registered fallback of 1457 ([codex-rs/login/src/server.rs#L78-L81](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/server.rs#L78-L81), [#L197](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/server.rs#L197), [#L641-L700](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/server.rs#L641-L700)). It requests the extra scopes `api.connectors.read api.connectors.invoke` ([codex-rs/login/src/server.rs#L580-L622](https://github.com/openai/codex/blob/be972c162ca343a90c279c800cf044b874d04914/codex-rs/login/src/server.rs#L580-L622)). Pi still sends `localhost`, and that still works (inferred from Pi shipping it).
3. **Pi has a newer "Sign in with ChatGPT" flow** on its `openai` provider ([packages/ai/src/auth/oauth/openai-chatgpt.ts](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-chatgpt.ts)). It uses dynamic client registration (`client_id=dynamic_agent_client`, and the issued id returns in the callback), `https://auth.openai.com/api/accounts/authorize`, `resource=https://api.openai.com/v1`, scope `… resource.invoke chatgpt.tokens.use.direct`, a stable `ext_agent_host_id=urn:uuid:<device uuid>` and `agent_name_hint`. Redirect is `http://127.0.0.1:1455/auth/callback` ([packages/ai/src/auth/oauth/openai-chatgpt.ts#L15-L29](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-chatgpt.ts#L15-L29), [#L225-L263](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/ai/src/auth/oauth/openai-chatgpt.ts#L225-L263)). The token is sent to the **public `api.openai.com/v1` Responses API**, not the ChatGPT backend. Pi's changelog (0.99.0, 2026-09-29, [packages/coding-agent/CHANGELOG.md#L942](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/CHANGELOG.md#L942)) says this flow "supersedes" `openai-codex`, which it briefly renamed "OpenAI Codex (legacy)". Pi's docs now present both flows ([packages/coding-agent/docs/subscriptions.md#L46-L49](https://github.com/earendil-works/pi/blob/8a2fe6a6d6a86f1524079755e3698d012176e841/packages/coding-agent/docs/subscriptions.md#L46-L49)): `openai` covers Go, Plus, Pro and Business, while `openai-codex` uses "your plan's Codex limits".
   - **Inference:** this flow is the more sanctioned-looking route for a third-party app (§18): no borrowed client id, a per-agent registration, and a public API. It has no device-code variant in Pi, so on Android it needs the loopback (or a pasted URL).

## 11. Does the localhost:1455 redirect work from Custom Tabs to an in-app server?

**Verified background:**

- RFC 8252 §7.3/§8.3 allows loopback redirects but recommends the IP literal over `localhost`, and says to listen on loopback only. Its Android appendix (B.2) lists only private-use schemes and claimed https (App Links), and does not mention loopback ([RFC 8252](https://www.rfc-editor.org/rfc/rfc8252)).
- On Android 14+, "App processes in the cached state are frozen 10 seconds after entering the cached state". Once frozen, "the system terminates any active TCP sockets maintained by the app". Frozen apps are thawed on events such as "a user resuming an activity" ([source.android.com: cached apps freezer](https://source.android.com/docs/core/perf/cached-apps-freezer)).
- Chrome's Local Network Access prompt (Chrome 142) covers `fetch()`, subresources and subframe navigation. Top-level navigation is not listed ([Chrome blog](https://developer.chrome.com/blog/local-network-access)).

**Inference** (needs a device test):

- **Reachability: yes.** Android apps share the device loopback. An app with `INTERNET` can bind `127.0.0.1:1455`, and Chrome (or the Custom Tab provider) can make a top-level redirect to `http://localhost:1455/…`, which LNA does not gate. The OAuth server only sees the redirect URI string, so the registered `localhost:1455` value works no matter which app is listening.
- **Liveness: the real risk.** While the Custom Tab is in front, Morph0's activity is stopped. Without a foreground service the process becomes cached, so on Android 14+ it can be frozen about 10 s later and its sockets killed. Most logins take longer than 10 s (password plus MFA). Mitigation: hold a foreground service (for example the `shortService` type, capped at about 3 minutes) for the duration of the login, then re-check.
- **Other caveats:** `localhost` may resolve to `::1` first, so bind both `127.0.0.1` and `::1` or accept the risk. Another app (Termux running Codex/Pi) may hold port 1455, and Pi's own comment notes the port is shared with the Codex CLI. The paste fallback is poor on mobile, because Chrome's error page for a dead localhost hides the URL.
- **Recommendation:** make **device-code** the default Android login for `openai-codex`: show the user code, open `https://auth.openai.com/codex/device` in a Custom Tab, and poll from a coroutine. Keep loopback plus a foreground service only as a fallback, or for the `openai` "Sign in with ChatGPT" flow.

## 12. What Morph0 needs to implement (Kotlin sketch of scope, not code)

1. `ProviderAuth` for `openai-codex`:
   - device-code login (§10.1), with loopback login as an optional extra;
   - Keystore-encrypted `{access, refresh, expires, accountId}`;
   - mutex-guarded refresh 5 min before expiry, plus once on a 401;
   - classification of permanent refresh failures.
2. An HTTP client for `POST https://chatgpt.com/backend-api/codex/responses`:
   - the headers in §2;
   - the body in §3 with `store:false`;
   - an SSE reader (OkHttp-sse or a line reader) that maps the §4 events into the Agent's message, tool-call and reasoning stream.
3. Conversation persistence that keeps each assistant output item verbatim: reasoning items with `encrypted_content`, `function_call` items with ids, and message ids. These are replayed as `input` on the next turn.
4. Optionally, a call to `GET /backend-api/codex/models?client_version=…` with a fallback to the static list, plus usage-limit UX from the 429 body and the `x-codex-*` headers.

## Open questions and limits

- No live request was made, so the backend's acceptance of a non-`pi`/`codex_cli_rs` `originator`, and the accepted `client_version` values for `/models`, are unverified.
- The authorization and terms question from §18 is unchanged. Nothing here shows that OpenAI permits a third-party Android app to use `app_EMoamEEZ73f0CkXaXp7hrann`. The newer dynamic-registration flow (§10.3) looks designed for third-party agents, but I found no OpenAI document stating its terms.
- Whether device-code login must be enabled per account (the 404 "not enabled for this server" path) is unverified.
