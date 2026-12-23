# Public MCP Server Contract & Chaos Audit Report

- **Audit date (UTC):** 2026-12-21T07:45:02.320Z
- **Re-probed (UTC):** 2026-12-23T15:16:05Z
- **Source:** Official MCP Registry (`registry.modelcontextprotocol.io/v0/servers`)
- **Scope:** Strictly read-only inspection (`initialize`, `tools/list`, static JSON Schema lint, malformed JSON-RPC check, nonexistent-tool error check). Zero real tool mutations.

## Correction Note (23 Dec 2026)

The original 21 Dec run counted 17 of 77 endpoints (22%) as broken or unreachable on `initialize`. On 23 Dec 2026 all 17 were re-probed with both `server/discover` (MCP 2026-07-28) and legacy `initialize`:

- 0 / 17 answered `server/discover`.
- 15 / 17 returned HTTP 401 (12 OAuth or API-key JSON bodies, 2 JSON-RPC `-32001` token errors, 1 that had failed fetch on 21 Dec). These were auth walls, not broken servers.
- 1 / 17 returned an HTTP 404 HTML page (`aero.avioverse/library`).
- 1 / 17 failed TLS (`ae.grovisor/grotax`, `UNEXPECTED_EOF_WHILE_READING`).

Root cause: `src/transport.ts` only raised HTTP status errors when the body was not JSON, so 401s with JSON bodies logged `Initialize failed (undefined): undefined` and slipped past the auth filter. Fixed in v0.2.0, which also adds a `server/discover` probe with fallback to `initialize`. The 52 audited server results below are unchanged.

## Headline Numbers

- **Registry candidates discovered:** 329
- **Endpoints probed:** 77
- **Public unauthenticated MCP servers fully audited:** **52** (covering **824 tools**)
- **Auth-required (401/403, skipped):** 23 (8 original + 15 reclassified in the 23 Dec 2026 re-probe)
- **Genuinely broken or unreachable:** 2 (2.6% of 77 probed, 3.7% of the 54 non-auth endpoints): `aero.avioverse/library` (HTTP 404 HTML) and `ae.grovisor/grotax` (TLS EOF)
- **Audited servers with at least one hard failure (protocol or schema error):** **6 / 52 (12%)**
- **Audited servers with hard JSON Schema errors (break OpenAI/Anthropic/Cursor strict tool calling):** **3 / 52 (6%)**
- **Audited servers passing completely clean (0 errors, 0 warnings):** **21 / 52 (40%)**

## Protocol & Chaos Check Failures

| Check | Failing Servers | % of Audited | Example Real Failures |
| :--- | ---: | ---: | :--- |
| `nonexistent_tool_rejection` | 3 | 6% | `ac.tandem/docs-mcp`: Protocol failure on nonexistent tool: HTTP 404 on tools/call: <!DOCTYPE html> <html lang="en"> <head> <meta charset="utf-8"> <meta name="vie; `ac.inference.sh/mcp`: Server returned success (isError !== true, no JSON-RPC error) for a nonexistent tool name; `agency.granek.signal/signal`: Server returned success (isError !== true, no JSON-RPC error) for a nonexistent tool name |
| `protocol_initialize_metadata` | 2 | 4% | `ac.inference.sh/mcp`: Initialize response omitted protocolVersion or serverInfo.name; `agency.granek.signal/signal`: Initialize response omitted protocolVersion or serverInfo.name |
| `malformed_json_handling` | 1 | 2% | `ai.1court.state/court-directory`: Unexpected handling of malformed JSON (HTTP stdio, err=This operation was aborted) |

## JSON Schema & Tool Contract Issues

| Issue Code | Severity | Affected Servers | % of Audited | Total Tool Occurrences | Real Example |
| :--- | :--- | ---: | ---: | ---: | :--- |
| `MISSING_PARAM_DESCRIPTION` | warning | 26 | 50% | 4614 | academy.apexai/apex-ai-academy -> latest_news (inputSchema.properties.limit): Parameter "limit" has no description |
| `UNION_TYPE_ARRAY` | warning | 14 | 27% | 172 | academy.apexai/apex-ai-academy -> agent_handoff (outputSchema.properties.previous_agents.items.properties.replaced_at): Union type array ["string","null"] can break strict LLM tool schema compilers |
| `REQUIRED_PROP_MISSING` | error | 2 | 4% | 10 | ae.brainy/grocery-prices -> estimate_move_to_dubai (inputSchema.anyOf[1].required): Required property "profit" is not declared in properties |
| `ARRAY_MISSING_ITEMS` | error | 1 | 2% | 2 | ag.kaswari/kaswari-ag -> kaswari_property_proof_quote (inputSchema.properties.listing_slugs): Array schema is missing "items" definition (rejected by OpenAI/Gemini tool calling) |
| `ROOT_COMBINATOR_UNSUPPORTED` | error | 1 | 2% | 1 | ae.brainy/grocery-prices -> estimate_move_to_dubai (inputSchema.anyOf): Top-level "anyOf" in inputSchema is rejected by Anthropic/OpenAI tool APIs |

## Heaviest Tool Schema Footprints (Context Token Bloat)

| Server | Tools | Est. Schema Tokens | Chaos Status | Schema Errors | Schema Warnings |
| :--- | ---: | ---: | :--- | ---: | ---: |
| `africa.divisi/divisi` | 47 | ~37,617 | warn | 0 | 286 |
| `ai.01010101/tools-capability-map` | 44 | ~36,474 | fail | 9 | 915 |
| `ag.kaswari/kaswari-ag` | 167 | ~27,155 | fail | 2 | 384 |
| `ae.brainy/grocery-prices` | 20 | ~25,971 | fail | 2 | 1221 |
| `ai.1alexander/ai-visibility-tracker` | 59 | ~22,223 | warn | 0 | 522 |
| `ai.1alexander/watchfire` | 59 | ~22,223 | warn | 0 | 522 |
| `ad.pantheon/mcp` | 41 | ~12,770 | warn | 0 | 8 |
| `academy.apexai/apex-ai-academy` | 30 | ~9,260 | warn | 0 | 81 |

## Full Audited Server Table

| Server | URL | Tools | Status | Checks Fail | Schema Errors | Schema Warnings |
| :--- | :--- | ---: | :--- | ---: | ---: | ---: |
| `academy.apexai/apex-ai-academy` | https://apexai.academy/mcp | 30 | warn | 0 | 0 | 81 |
| `ac.colleague/meeting-polls` | https://colleague.ac/polls/mcp | 15 | warn | 0 | 0 | 71 |
| `academy.ase/periodic-system` | https://ase.academy/mcp | 4 | warn | 0 | 0 | 8 |
| `academy.jasonlau/classes` | https://jasonlau.academy/mcp | 6 | pass | 0 | 0 | 0 |
| `ac.mizan/registry` | https://mizan.ac/mcp | 6 | warn | 0 | 0 | 156 |
| `ac.compare/air-conditioners` | https://compare.ac/api/mcp | 14 | pass | 0 | 0 | 0 |
| `ac.tandem/docs-mcp` | https://tandem.ac/mcp | 13 | fail | 1 | 0 | 0 |
| `ad.getle/leads` | https://mcp.getle.ad/mcp | 35 | pass | 0 | 0 | 0 |
| `ac.inference.sh/mcp` | https://sh.inference.ac | 0 | fail | 2 | 0 | 0 |
| `ae.begad/shop` | https://begad.ae/api/agent/mcp | 11 | warn | 0 | 0 | 13 |
| `ad.pantheon/mcp` | https://mcp.pantheon.ad/mcp | 41 | warn | 0 | 0 | 8 |
| `ad.inside/inside-ads` | https://app.inside.ad/api/mcp | 3 | warn | 0 | 0 | 22 |
| `ae.brainy.tipline/gta6` | https://tipline.brainy.ae/mcp | 6 | pass | 0 | 0 | 0 |
| `ae.brainy/brainy-48` | https://48.brainy.ae/mcp | 6 | warn | 0 | 0 | 18 |
| `ad.tide/mcp` | https://api.tide.ad/mcp | 38 | warn | 0 | 0 | 7 |
| `ae.alexeysound/alexey-sound` | https://alexeysound.ae/agent.php | 3 | pass | 0 | 0 | 0 |
| `ae.beachclubs/mcp` | https://www.beachclubs.ae/mcp | 4 | warn | 0 | 0 | 91 |
| `ae.brainy.tax/uae-tax-rules` | https://tax.brainy.ae/mcp | 5 | pass | 0 | 0 | 0 |
| `ae.employerofrecord/moha` | https://employerofrecord.ae/mcp | 5 | pass | 0 | 0 | 0 |
| `ae.genosys/genosys` | https://genosys.ae/mcp | 11 | warn | 0 | 0 | 30 |
| `ae.datadubai/dubai-real-estate` | https://mcp.datadubai.ae/mcp | 6 | pass | 0 | 0 | 0 |
| `ae.mrk/dubai-property` | https://mrk.ae/api/mcp | 22 | pass | 0 | 0 | 0 |
| `ae.wevalue/wevalue-ai` | https://wevalue-prod-8cac80b53987.herokuapp.com/mcp | 1 | pass | 0 | 0 | 0 |
| `ae.discond/discond` | https://mcp.discond.ae/mcp | 10 | pass | 0 | 0 | 0 |
| `ae.ovation/properties` | https://mcp.ovation.ae/mcp | 11 | warn | 0 | 0 | 16 |
| `ae.hirevana/hirevana` | https://app.hirevana.ae/mcp | 3 | warn | 0 | 0 | 29 |
| `ae.projectory/mcp` | https://mcp.projectory.ae/mcp | 4 | warn | 0 | 0 | 170 |
| `ae.brainy/grocery-prices` | https://prices.brainy.ae/mcp | 20 | fail | 0 | 2 | 1221 |
| `aero.events/events` | https://events.aero/mcp/events | 5 | pass | 0 | 0 | 0 |
| `africa.divisi/divisi` | https://divisi.africa/mcp | 47 | warn | 0 | 0 | 286 |
| `ag.hood/name-service` | https://www.hood.ag/api/mcp | 5 | warn | 0 | 0 | 3 |
| `agency.almostimpossible/site` | https://www.almostimpossible.agency/mcp | 6 | warn | 0 | 0 | 53 |
| `agency.goji/goji` | https://mcp.goji.agency/mcp | 9 | warn | 0 | 0 | 4 |
| `ag.kaswari/kaswari-ag` | https://mcp.kaswari.ag/ag | 167 | fail | 0 | 2 | 384 |
| `agency.justidea/justidea-agency` | https://justidea.agency/mcp | 8 | warn | 0 | 0 | 1 |
| `agency.ottobot/business-contact-finder` | https://business-contact-finder-mcp.ottobot2025.workers.dev/mcp | 1 | pass | 0 | 0 | 0 |
| `agency.ottobot/contractor-license-changes` | https://license-changes-mcp.ottobot2025.workers.dev/mcp | 2 | pass | 0 | 0 | 0 |
| `ag.rainbow/swap` | https://api.rainbow.ag/api/mcp | 1 | warn | 0 | 0 | 37 |
| `agency.granek.signal/signal` | https://signal.granek.agency/mcp | 0 | fail | 2 | 0 | 0 |
| `ae.plantguide/dubai-gardening` | https://plantguide.ae/mcp | 18 | pass | 0 | 0 | 0 |
| `ai.01010101/switchcheck` | https://switch.01010101.ai/mcp | 3 | pass | 0 | 0 | 0 |
| `agency.thebureauoflostcontext/bureau-public` | https://thebureauoflostcontext.agency/mcp | 5 | warn | 0 | 0 | 112 |
| `ai.01010101/tools-capability-map` | https://tools.01010101.ai/mcp | 44 | fail | 0 | 9 | 915 |
| `agency.zoll/ausfuhr` | https://zoll.agency/mcp | 8 | pass | 0 | 0 | 0 |
| `ai.0miss/receptionist` | https://0miss.ai/mcp | 4 | pass | 0 | 0 | 0 |
| `ai.1alexander/ai-visibility-tracker` | https://1alexander.ai/ai-visibility-tracker/api/mcp | 59 | warn | 0 | 0 | 522 |
| `agency.thirdhemisphere/ai-authority-index` | https://thirdhemisphere.agency/mcp | 12 | warn | 0 | 0 | 6 |
| `ai.4ai/domains` | https://4ai.ai/mcp | 10 | pass | 0 | 0 | 0 |
| `africa.transfersco/fares` | https://www.transfersco.africa/v1/mcp/public | 4 | pass | 0 | 0 | 0 |
| `ai.1alexander/watchfire` | https://1alexander.ai/watchfire/mcp | 59 | warn | 0 | 0 | 522 |
| `ai.28in28/agent-service-desk` | https://28in28.ai/mcp | 3 | pass | 0 | 0 | 0 |
| `ai.1court.state/court-directory` | https://state.1court.ai/api/mcp | 11 | warn | 1 | 0 | 0 |
