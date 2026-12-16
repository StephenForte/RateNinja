# Rate Ninja partner integration

Rate access depends on the credential and account.

| Access | Who | Credential | Prices |
| --- | --- | --- | --- |
| Same-origin session | The signed-in user | HTTP-only cookie `rate_ninja_session` | Contract owner: base contract price. Customer: that customer's active margin on the linked owner's base |
| Demo API | Anyone who has the shared demo key | `X-API-Key` | Base contract price for the whole demo database. Not a company's private credential |
| Partner API and MCP | A Contract Owner or Freight Forwarder/Customer user who approved a registered OAuth client | Bearer access token, audience `rn:partner-api` | Owners: base contract prices and predictive estimates. Customers: their own prices through active links |

Contract Owner and Freight Forwarder/Customer accounts can authorize the partner API and MCP. The demo key is rejected there: MCP reads a bearer access token; partner REST also supports the buyer keys described below.

Booking requests are the exception on price. Those responses carry the customer price stored on the request (and the requester in the owner view), and they do not carry the base price. A contract owner lists and reads them with `bookings:read` and approves or declines them with `bookings:write`. That decision changes data and is final. Customers can list, read and create their own booking requests through the partner API and MCP.

## Per-buyer API keys (D-037)

Sign in as an active `Freight Forwarder/Customer` user and open **Profile → API keys**
(`/profile/api-keys`). Enter a required label (up to 80 characters) and choose **Create key**.
Copy the `rnb_` key immediately: it is shown only once. Each user can have at most five active
keys. The list shows only that user's labels, prefixes, creation time, last use and revocation
time. Choose **Revoke** to stop a key immediately; create a replacement to rotate it.

Send the key in `X-Buyer-API-Key` to partner REST routes. Keys have no expiry and do not need
server configuration. The server stores only a SHA-256 hash; audit events contain only the key id
and prefix. Creation and revocation require the buyer's session and CSRF token. Contract owners
and other company types cannot create keys or manage another user's keys.

Unknown or revoked keys return 401 `invalid_token`. A missing or disabled owner, or an owner
whose company is no longer a customer, returns 403 `buyer_access_denied`; those checks read the
live account and company on every call. Sending a bearer credential and the buyer header
together returns 400 `invalid_request`.

The key has exactly `profile:read rates:read sailings:read`. The partner limit of 60 requests per
60 seconds applies per user using client id `buyer-api-key`; excess requests return 429.
Booking reads, creates and decisions return 403 `insufficient_scope`. Owner-only operations still
refuse customer access. The header authenticates no MCP, OAuth, admin, demo or session route.

- `GET /api/partner/v1/me/profile` requires `profile:read`, supports either company type and
  returns the same body as `/oauth/userinfo`: `sub`, `name`, `companyId`, `companyName`,
  `companyType`, `active`. It accepts a partner bearer token or the buyer key. OAuth userinfo
  itself continues accepting bearer tokens only.
- `GET /api/partner/v1/me/available-rates` returns the calling customer's current prices through active links. Expired rates are omitted.
- `GET /api/partner/v1/me/sailings` requires `sailings:read` and accepts customer OAuth tokens
  as well as the buyer key. For a customer, `data` contains the same row objects as the session
  sailing list, restricted to active linked owners, with optional case-insensitive exact `carrier`
  and `originPort` filters and exclusive `after` date. Pagination uses `page` and `pageSize`
  (defaults 1 and 50, ceilings 10000 and 100), ordered by departure then id. The body is
  `{data, meta}` with total, page, pageSize, returned and the allocation notice.
  Owner response fields and ordering are unchanged. The single-sailing REST route and
  `rateninja_list_my_sailings` on MCP remain owner-only.

## Deployment gate

This gate controls OAuth and bearer-authenticated access, including MCP. The per-buyer
API key on REST does not depend on OAuth being enabled.

`partnerOauthEnabled()` in `lib/config.js` is the only switch.

| `PARTNER_OAUTH_ENABLED` | Result |
| --- | --- |
| `true` | Partner OAuth, the partner API, and `POST /mcp` run |
| `false` | They are refused |
| Unset | On, unless `NODE_ENV` is `production`, in which case they are off |

When the gate is closed:

- `GET` or `POST /oauth/authorize` returns 403 HTML: "Partner sign-in is turned off until the production security gates are opened."
- `POST /oauth/token` returns 403 `partner_oauth_disabled`.
- Partner routes and `GET /oauth/userinfo` return 403 `partner_oauth_disabled`.
- `POST /mcp` returns 403 with JSON-RPC error code `-32001` and message `partner_oauth_disabled`.

`GET /.well-known/oauth-authorization-server` and `GET /.well-known/oauth-protected-resource` still return metadata. They do not check the gate.

On 2026-10-13 the operator confirmed that production is running with this gate open. `render.yaml` sets `PARTNER_OAUTH_ENABLED` to `true`, because a blueprint sync overwrites the dashboard. The code still refuses production when the variable is unset or `false`. This guide has no production key, client secret, or password.

## Customer accounts

Company types `Contract Owner` and `Freight Forwarder/Customer` can approve a client. Other or blank types are refused with `access_denied` / `unsupported_company_type` at authorize, and rejected at code exchange, refresh and access-token verification. Company type is read live on each call; it is never a token role claim.

Both supported company types can list and revoke grants with `GET /oauth/consents` and `DELETE /oauth/consents/{clientId}` on Connected apps. Unsupported types receive 403.

An account that still has to change a temporary password gets 403 HTML and no grant. Change the password, then try again.

## Prices

Base contract price is the stored container amount, rounded to a whole dollar, with no customer margin. `rate20D` is number or null (no price on file). `rate40D` is number or null (no price on file). `rate40HC` is number or null (no price on file). A stored 0 stays 0. A missing container price is null, on a stored rate and on a predictive estimate.

```json
{ "rate20D": 1000, "rate40D": null, "rate40HC": null }
```

Partner rate and sailing payloads set `source` to `base_contract`. `currency` and `updatedAt` are `null` because those columns are not stored. `allocationEvidence` is false and `capacityQuantity` is `null`. Owner rate list and detail responses in REST and MCP include the per-request `maxSlotsAllowed` (integer or `null`). The list `notice` is: "Rate and sailing records are not evidence of allocatable or transferable capacity."

Customer margin price is the session browsing price for a customer. `customerPrice` applies the active link's margin: a stored `margin_percent` greater than 1 is a whole percent, and a stored value of 1 or less is a fraction (so 1 means 100%). It then adds `margin_number` and rounds to a whole dollar. Only an active link is visible. Customer available-rates responses on the partner API and MCP apply this margin. Owner base-rate and demo responses do not.

Predictive estimate is not a saved price. The shared rule is: the `after` date must be more than 90 UTC days ahead, or the error is `Departing after must be more than 90 days in the future.` The period count is `floor(daysUntil / 30)`. A container price on file becomes `round(base * (1 + periods * 0.05))`. A missing base stays null. The latest rate for that route is used (latest expiration date; the route key is carrier, origin, destination, and arrival). Nothing is written to the database.

Owner-scoped predictive calls (partner and MCP) follow that formula on the token's owner only. Optional `carrier` and `originPort` are case-insensitive exact matches, the same match as partner rates. Output is base contract pricing marked `estimate: true`. `meta` includes `after`, `basis.formula` (`5_percent_per_full_30_day_period`), `basis.fullThirtyDayPeriods`, `basis.selection` (`latest_expiration_per_route`), `owner.companyId`, `owner.companyName`, and the usual list fields. `owner.companyId` is the company row id. No customer margin is applied.

Session `GET /api/rates/predictive` uses the same formula and then, for a customer, the active margin. The JSON flag is `predictive: true`. `rateEffectiveDate` is the requested `after` date and `rateExpirationDate` is `N/A`.

Demo `GET /api/v1/predictive-pricing` uses the same formula on base amounts only. It requires `carrier`, `originPort`, and `after`. Carrier and origin are case-sensitive exact matches. There is no pagination and no owner filter.

## Configuration

| Variable | Purpose |
| --- | --- |
| `SESSION_SECRET` | Signs browser session cookies. Required for sign-in |
| `OAUTH_SIGNING_SECRET` | Signs partner access tokens. Falls back to `SESSION_SECRET` |
| `PARTNER_OAUTH_ENABLED` | Gate described above |
| `RATE_NINJA_API_KEY` | Shared demo key for `/api/v1/rates`, `/api/v1/sailings`, and `/api/v1/predictive-pricing`. Not a partner credential |
| `SQLITE_DB_PATH` | SQLite file. Default is `data/rateninja.db` under the app directory |
| `HOST` | Default `0.0.0.0` |
| `PORT` | Default `3000`. Render provides this |
| `PUBLIC_ORIGIN` | Origin used for password-reset links. Default `https://rate-ninja.onrender.com` |
| `RESEND_API_KEY`, `RESEND_FROM` | Password-reset mail. Do not commit either value |

Local redirect URIs may be `http://localhost` or `http://127.0.0.1`, including a port. Every other redirect must be `https`. No user, password, or fragment is allowed.

Passwords are Argon2id. Reset links expire after 30 minutes, work once, and only a hash is stored. The reset response does not say whether the account exists.

## OAuth connection

A system administrator registers the client under Admin, OAuth clients. Confidential clients receive a secret once, at creation or rotation. Public clients have no secret and must not send one. The first seeded display name is Capacity Exchange; administrators can register more clients. Edit changes the display name, redirect URIs, allowed scopes, and status. Delete permanently removes the client and its connections and preserves audit history. Capacity Exchange can be disabled.

1. The client sends the user to `GET /oauth/authorize` with `response_type=code`, `client_id`, `redirect_uri`, `scope`, `state`, `code_challenge`, and `code_challenge_method=S256`. `state` is required and at most 512 characters. `scope` is space-separated. The server grants the requested scopes that this client is allowed, drops the rest, and answers `invalid_scope` when nothing remains.
2. If the user is not signed in, the server redirects to `/login` and then back. Contract owners and customers see consent wording for their own company type. Unsupported types are redirected with `access_denied` / `unsupported_company_type`.
3. Approve posts the same fields plus `decision=approve` and `csrf_token`. Deny posts `decision=deny`.
4. The redirect carries `code` and `state`. The code lives 60 seconds and works once.
5. `POST /oauth/token` with `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier`, and, for a confidential client, `client_secret` in the body. JSON or form body. The verifier is 43 to 128 characters from `A-Z`, `a-z`, `0-9`, `-`, `.`, `_`, `~`.
6. The token response is `token_type` `Bearer`, `expires_in` 600, `access_token`, `refresh_token`, and `scope`.

Approving again for the same user and client revokes that client's previous grant. The samples below use a second registered client for the token request so that exchange does not revoke the token used by the later calls.

Refresh with `grant_type=refresh_token`. The refresh token lasts 30 days and rotates on use. Reuse of an old refresh token revokes that token family. The access token's audience is `rn:partner-api`. Revocation is checked on the next API or MCP call.

Scopes are `profile:read`, `rates:read`, `sailings:read`, `bookings:read`, and `bookings:write`. Predictive pricing requires `rates:read`. `bookings:read` lists and reads booking requests for the token's company. `bookings:write` approves or declines them. A read scope does not include the write. The consent page says, in words, that an app with `bookings:write` can approve or decline booking requests for the company. A missing scope is 403 `insufficient_scope` on the partner API. On MCP it is HTTP 200 with `result.isError` true and `error` `insufficient_scope`. The seeded Capacity Exchange client is allowed `profile:read`, `rates:read`, and `sailings:read` only. Booking scopes are not added to a client that already exists. Discovery advertises all five scopes, in that order, on the authorization server and on both protected-resource documents. The consent page lists the scopes that will be granted, and the `bookings:write` note appears only when that scope is one of them. A client receives a scope only when an administrator allowed it and the user approved that consent page. Existing credentials can use only their stored scopes that the client still allows. Code exchange and refresh issue that subset and fail if it is empty. Refresh saves the reduced scope set for future refreshes.

`companyId` in userinfo and in the profile tool is the company row id from the token, not a separate business code. The tool cannot be given another company's id. Ownership comes from the token.

## Endpoints

- `GET` and `POST /oauth/authorize`
- `POST /oauth/token`
- `POST /oauth/revoke`
- `GET /oauth/userinfo` (scope `profile:read`)
- `GET /oauth/consents` and `DELETE /oauth/consents/{clientId}` (session, owner or customer, CSRF on delete)
- `GET /api/partner/v1/me/rates` and `GET /api/partner/v1/me/rates/{rateId}` (`rates:read`)
- `GET /api/partner/v1/me/sailings` and `GET /api/partner/v1/me/sailings/{sailingId}` (`sailings:read`)
- `GET /api/partner/v1/me/predictive-pricing` (`rates:read`)
- `GET /api/partner/v1/me/booking-requests` and `GET /api/partner/v1/me/booking-requests/{id}` (`bookings:read`)
- `POST /api/partner/v1/me/booking-requests/{id}/decision` (`bookings:write`) with body `{ "decision": "approved" }` or `{ "decision": "declined" }`
- `POST /mcp`. A signed-in `GET /mcp` stays open as `text/event-stream`, sends `notifications/tools/list_changed` when it opens, and then stays open so the client can keep calling POST. Other methods return 405. When partner sign-in is off, GET returns 403.
- `GET /.well-known/oauth-authorization-server`
- `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp`
- `GET /api/health`

Partner ids in the path are letters, digits, `_`, and `-`.

Empty authorized rate or sailing lists are HTTP 200 with `data: []`. An unknown id on the partner API is HTTP 404 `not_found`. The same miss on MCP is HTTP 200, `result.isError` true, `error` `not_found`.

`GET /api/health` reports the database, session secret, and signing key, the hash algorithm, and `partnerOauthEnabled`. It does not return secret values.

## Rate limits

Demo data routes: 60 requests per 60-second window for the whole server process. Over the limit: HTTP 429 `Demo API rate limit exceeded. Try again in a minute.` `GET /api/v1` does not check the key and does not count against this limit.

Partner routes and `POST /mcp` share one window per client id plus user: 60 requests per 60 seconds. Partner HTTP 429 body is `rate_limited` / `Partner API rate limit exceeded. Try again in a minute.` MCP HTTP 429 is JSON-RPC code `-32001`, message `rate_limited`.

## Filters and pagination

Partner list routes and the MCP list tools take the same filters. `page` defaults to 1 and the ceiling is 10000. `pageSize` defaults to 50 and the ceiling is 100.

On the partner query string, a missing, blank, zero, negative, or non-integer page or page size falls back to the default. A value above the ceiling is lowered to the ceiling. A bad `effectiveDate` is HTTP 400 `effectiveDate must be YYYY-MM-DD.`

MCP checks the tool arguments before the tool runs. `page` outside 1..10000, `pageSize` outside 1..100, a missing required field, an unknown property, a wrong type, or a non-`YYYY-MM-DD` date is HTTP 200 with `result.isError` true and `error` `invalid_request`. The partner query string still coerces an out-of-range page or page size, which is the partner rate behavior.

| Call | Filters |
| --- | --- |
| Partner rates | Current rates only. Optional `carrier`, `originPort`, `destinationPort`: case-insensitive exact match. Optional `effectiveDate` narrows within current rates: the rate's effective date is on or before that day and the expiration is blank or on or after that day. A past `effectiveDate` returns only rates still current today |
| Partner sailings | Optional `carrier` and `originPort` (the departure port): case-insensitive exact match. Optional `after`: `departure` is greater than the given value |
| Partner predictive | Required `after` (`YYYY-MM-DD`, more than 90 days ahead). Optional `carrier` and `originPort`: case-insensitive exact match. Missing `after` is HTTP 400 `after query parameter is required.` |
| Partner booking requests | Optional `status`: `pending`, `approved`, or `declined`. Anything else is HTTP 400 `invalid_request`. `page` and `pageSize` use the same default and ceiling as the other partner lists. Order is newest first (`created_at`, then `id`) and stays stable across pages. A decision body must be a JSON object. Bad JSON, a non-object body, or an unknown decision is HTTP 400 `invalid_request`. A second decision is HTTP 409 `already_decided` |
| Demo rates | Current rates only. Optional `carrier`, `originPort`, `destinationPort`: case-insensitive substring. `page` and `pageSize` use the same default and ceiling as partner lists. `meta.total` counts current rates |
| Demo sailings | Required `carrier`, `originPort`, and `after`. Carrier and departure port are case-sensitive exact matches. `departure` is greater than `after`. No pagination. Missing any of the three is HTTP 400 `Carrier, originPort, and after query parameters are required.` |
| Demo predictive | Required `carrier`, `originPort`, and `after`. Carrier and origin are case-sensitive exact matches. Same 400 text if one is missing. No pagination |
| Session `GET /api/rates` | Current rates only. No query filters. Contract owners see their own rows at the base price. Customers see each active linked owner's rows with that margin. Body is `{ "rates": [...] }` |
| Session `GET /api/sailings` | Required `carrier`, `originPort`, and `after`. Case-insensitive exact match on the rows that account can see. The 400 text is `Carrier, origin port, and effective date are required.` The query parameter is still `after` |
| Session `GET /api/rates/predictive` | Required `after`. Same 90-day rule |

Demo rate objects use `notes1`, `rateType`, and no `source` field. Each `GET /api/v1/rates` row includes `maxSlotsAllowed` (an integer, or null when never set) immediately after `rateExpirationDate`. Partner rate objects use `notes` and `source`. Session rate objects add `ownerCompanyName`.

## API-to-tool coverage

For owners, equivalent authorized requests return the same data and metadata on the partner route and the MCP tool. Customer REST sailing lists are also available under D-035; customer MCP sailing tools remain owner-only. Company ownership comes from the authenticated account. The demo API key is not accepted on `/mcp` or any partner route.

| Capability | API | MCP tool | Scope |
| --- | --- | --- | --- |
| REST subject and company | `GET /api/partner/v1/me/profile` | `rateninja_get_my_profile` | `profile:read` |
| Current subject and company | `GET /oauth/userinfo` | `rateninja_get_my_profile` | `profile:read` |
| Current rate search and pagination | `GET /api/partner/v1/me/rates` | `rateninja_list_my_rates` | `rates:read` |
| One current rate. An expired id is not found | `GET /api/partner/v1/me/rates/{rateId}` | `rateninja_get_my_rate` | `rates:read` |
| Sailing search and pagination | `GET /api/partner/v1/me/sailings` | `rateninja_list_my_sailings` | `sailings:read` |
| One authorized sailing | `GET /api/partner/v1/me/sailings/{sailingId}` | `rateninja_get_my_sailing` | `sailings:read` |
| Predictive pricing | `GET /api/partner/v1/me/predictive-pricing` | `rateninja_get_my_predictive_pricing` | `rates:read` |
| Current rate date ranges | `GET /api/partner/v1/me/rate-date-ranges` | `rateninja_list_rate_date_ranges` | `rates:read` |
| Current origin ports | `GET /api/partner/v1/me/origin-ports` | `rateninja_list_valid_origin_ports` | `rates:read` |
| Current destination ports | `GET /api/partner/v1/me/destination-ports` | `rateninja_list_valid_destination_ports` | `rates:read` |
| Current contract owners | `GET /api/partner/v1/me/contract-owners` | `rateninja_list_valid_contract_owners` | `rates:read` |
| Sailing date ranges | `GET /api/partner/v1/me/sailing-date-ranges` | `rateninja_list_sailing_date_ranges` | `sailings:read` |
| Predictive date ranges | `GET /api/partner/v1/me/predictive-date-ranges` | `rateninja_list_predictive_date_ranges` | `rates:read` |
| Booking request search and pagination | `GET /api/partner/v1/me/booking-requests` | `rateninja_list_my_booking_requests` | `bookings:read` |
| One booking request | `GET /api/partner/v1/me/booking-requests/{id}` | `rateninja_get_my_booking_request` | `bookings:read` |
| Approve or decline a booking request | `POST /api/partner/v1/me/booking-requests/{id}/decision` | `rateninja_decide_booking_request` | `bookings:write` |

The demo predictive route remains `GET /api/v1/predictive-pricing`. It is not owner-scoped and still requires `carrier`, `originPort`, and `after`. The partner and MCP predictive calls are limited to the token's contract owner.

An MCP `tools/call` is checked against the tool's `inputSchema` before the tool runs. Scope is checked before the arguments, so a token without `bookings:write` learns nothing from a decide call. MCP rate, sailing, and predictive reads write the same audit event as the matching partner read, with the same user and client, plus `detail.channel` of `mcp`. Booking reads write `partner_booking_requests_read`. A decision writes `booking_request_decided` with `clientId` and `detail.channel` of `api` or `mcp`. A decision made in the app does not gain those fields. Profile follows `/oauth/userinfo` and does not write a data-read audit. Audit details do not include tokens or the query payload.

`tools/list` returns each tool's `name`, `description`, and `inputSchema`. Tools that publish annotations include them. It does not return the scope. A listed tool still requires its scope.

| Tool | Scope | Required | Optional |
| --- | --- | --- | --- |
| `rateninja_get_my_profile` | `profile:read` | none | none |
| `rateninja_list_my_rates` | `rates:read` | none | `carrier`, `originPort`, `destinationPort`, `effectiveDate`, `page`, `pageSize` |
| `rateninja_get_my_rate` | `rates:read` | `rateId` | none |
| `rateninja_list_my_sailings` | `sailings:read` | none | `carrier`, `originPort`, `after`, `page`, `pageSize` |
| `rateninja_get_my_sailing` | `sailings:read` | `sailingId` | none |
| `rateninja_get_my_predictive_pricing` | `rates:read` | `after` | `carrier`, `originPort`, `page`, `pageSize` |
| `rateninja_list_rate_date_ranges` | `rates:read` | none | `carrier`, `originPort`, `destinationPort`, `page`, `pageSize` |
| `rateninja_list_valid_origin_ports` | `rates:read` | none | `page`, `pageSize` |
| `rateninja_list_valid_destination_ports` | `rates:read` | none | `page`, `pageSize` |
| `rateninja_list_valid_contract_owners` | `rates:read` | none | `page`, `pageSize` |
| `rateninja_list_sailing_date_ranges` | `sailings:read` | none | `originPort`, `page`, `pageSize` |
| `rateninja_list_predictive_date_ranges` | `rates:read` | none | `originPort`, `destinationPort`, `page`, `pageSize` |
| `rateninja_list_my_booking_requests` | `bookings:read` | none | `status` (`pending`, `approved`, or `declined`), `page`, `pageSize` |
| `rateninja_get_my_booking_request` | `bookings:read` | `requestId` | none |
| `rateninja_decide_booking_request` | `bookings:write` | `requestId`, `decision` (`approved` or `declined`) | none |

Every tool rejects unknown properties. Dates are `YYYY-MM-DD`. Profile, rate, sailing, and predictive tools are read-only. `rateninja_decide_booking_request` changes data: it approves or declines a booking request, and the decision is final. Its annotations are `readOnlyHint` false, `destructiveHint` true, and `idempotentHint` false. The two booking read tools set `readOnlyHint` true. A booking read does not change unread state. A decision is unread for the customer in the app. Customers can list, read and create their own booking requests.

`initialize` echoes a requested `protocolVersion` when this server supports it. Otherwise it answers the latest supported version. The supported set exercised with MCP Inspector 2.10.1 and the tests is `2025-11-25` and `2025-03-26`. `2025-11-25` is the latest of those. Send it as `initialize` `params.protocolVersion`. If the `mcp-protocol-version` header is present and is not one of those two values, `POST /mcp` returns HTTP 400 `Unsupported protocol version` and does not accept the token yet.

`serverInfo.name` is `rateninja` and `serverInfo.version` is `1.0.0`. `capabilities.tools.listChanged` is true. The event stream sends `notifications/tools/list_changed` once when it opens.

## Revoke

An owner or customer can revoke from Connected apps (`/profile/connected-apps`), which calls `DELETE /oauth/consents/{clientId}` with header `X-CSRF-Token`. The client can also `POST /oauth/revoke` with `client_id`, the token, and, for a confidential client, `client_secret`. A known access token or refresh token revokes that grant and its refresh family. An unknown token still returns HTTP 200 and `{}` when the client authenticates. The next partner or MCP call with the revoked token is 401 `invalid_token`.

## Samples

The host below is a local server on port 3000. Replace the `YOUR_*` placeholders. Do not put a real key, secret, token, or password in this file. `docs-rate-1` and `docs-sail-1` are sample row ids. `after=2027-06-15` must be more than 90 UTC days ahead of the server's current day; the predictive samples assume that.

```example
# partner: discovery authorization-server
curl -sS -o /dev/null -w '%{http_code}' 'http://127.0.0.1:3000/.well-known/oauth-authorization-server'
```

```example
# partner: discovery protected-resource
curl -sS -o /dev/null -w '%{http_code}' 'http://127.0.0.1:3000/.well-known/oauth-protected-resource'
```

```example
# partner: health
curl -sS -o /dev/null -w '%{http_code}' 'http://127.0.0.1:3000/api/health'
```

```example
# partner: demo index
curl -sS -o /dev/null -w '%{http_code}' 'http://127.0.0.1:3000/api/v1'
```

```example
# partner: demo rates
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'X-API-Key: YOUR_DEMO_API_KEY' \
  'http://127.0.0.1:3000/api/v1/rates?carrier=MSC&originPort=Shanghai&destinationPort=Los%20Angeles&page=1&pageSize=25'
```

```example
# partner: demo sailings
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'X-API-Key: YOUR_DEMO_API_KEY' \
  'http://127.0.0.1:3000/api/v1/sailings?carrier=MSC&originPort=Shanghai&after=2026-01-01'
```

```example
# partner: demo predictive
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'X-API-Key: YOUR_DEMO_API_KEY' \
  'http://127.0.0.1:3000/api/v1/predictive-pricing?carrier=MSC&originPort=Shanghai&after=2027-06-15'
```

```example
# partner: login
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Content-Type: application/json' \
  --data '{"username":"YOUR_USERNAME","password":"YOUR_PASSWORD"}' \
  'http://127.0.0.1:3000/api/auth/login'
```

```example
# partner: session rates
curl -sS -o /dev/null -w '%{http_code}' \
  -b 'rate_ninja_session=YOUR_SESSION_COOKIE' \
  'http://127.0.0.1:3000/api/rates'
```

```example
# partner: session predictive
curl -sS -o /dev/null -w '%{http_code}' \
  -b 'rate_ninja_session=YOUR_SESSION_COOKIE' \
  'http://127.0.0.1:3000/api/rates/predictive?after=2027-06-15'
```

```example
# partner: session sailings
curl -sS -o /dev/null -w '%{http_code}' \
  -b 'rate_ninja_session=YOUR_SESSION_COOKIE' \
  'http://127.0.0.1:3000/api/sailings?carrier=MSC&originPort=Shanghai&after=2026-01-01'
```

```example
# partner: customer session rates
curl -sS -o /dev/null -w '%{http_code}' \
  -b 'rate_ninja_session=YOUR_CUSTOMER_SESSION_COOKIE' \
  'http://127.0.0.1:3000/api/rates'
```

```example
# partner: authorize anonymous
curl -sS -o /dev/null -w '%{http_code}' \
  'http://127.0.0.1:3000/oauth/authorize?response_type=code&client_id=YOUR_CLIENT_ID&redirect_uri=http%3A%2F%2F127.0.0.1%2Fcallback&scope=profile%3Aread%20rates%3Aread%20sailings%3Aread&state=example-state&code_challenge=docs-challenge&code_challenge_method=S256'
```

```example
# partner: authorize customer
curl -sS -o /dev/null -w '%{http_code}' \
  -b 'rate_ninja_session=YOUR_CUSTOMER_SESSION_COOKIE' \
  'http://127.0.0.1:3000/oauth/authorize?response_type=code&client_id=YOUR_CLIENT_ID&redirect_uri=http%3A%2F%2F127.0.0.1%2Fcallback&scope=profile%3Aread%20rates%3Aread%20sailings%3Aread&state=example-state&code_challenge=docs-challenge&code_challenge_method=S256'
```

```example
# partner: token
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Content-Type: application/json' \
  --data '{"grant_type":"authorization_code","code":"YOUR_AUTHORIZATION_CODE","redirect_uri":"http://127.0.0.1/callback","client_id":"YOUR_TOKEN_CLIENT_ID","client_secret":"YOUR_TOKEN_CLIENT_SECRET","code_verifier":"YOUR_CODE_VERIFIER"}' \
  'http://127.0.0.1:3000/oauth/token'
```

```example
# partner: userinfo
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/oauth/userinfo'
```

```example
# partner: partner rates
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/api/partner/v1/me/rates?carrier=MSC&originPort=Shanghai&destinationPort=Los%20Angeles&effectiveDate=2026-06-01&page=1&pageSize=25'
```

```example
# partner: partner rate
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/api/partner/v1/me/rates/docs-rate-1'
```

```example
# partner: partner sailings
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/api/partner/v1/me/sailings?carrier=MSC&originPort=Shanghai&after=2026-01-01&page=1&pageSize=25'
```

```example
# partner: partner sailing
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/api/partner/v1/me/sailings/docs-sail-1'
```

```example
# partner: partner predictive
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/api/partner/v1/me/predictive-pricing?after=2027-06-15&carrier=MSC&originPort=Shanghai&page=1&pageSize=25'
```

```example
# partner: mcp initialize
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'mcp-protocol-version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"docs-example","version":"0"}}}' \
  'http://127.0.0.1:3000/mcp'
```

```example
# partner: mcp tools/list
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'mcp-protocol-version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  'http://127.0.0.1:3000/mcp'
```

```example
# partner: mcp profile
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'mcp-protocol-version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"rateninja_get_my_profile","arguments":{}}}' \
  'http://127.0.0.1:3000/mcp'
```

```example
# partner: mcp list rates
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'mcp-protocol-version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"rateninja_list_my_rates","arguments":{"carrier":"MSC","originPort":"Shanghai","destinationPort":"Los Angeles","effectiveDate":"2026-06-01","page":1,"pageSize":25}}}' \
  'http://127.0.0.1:3000/mcp'
```

```example
# partner: mcp get rate
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'mcp-protocol-version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"rateninja_get_my_rate","arguments":{"rateId":"docs-rate-1"}}}' \
  'http://127.0.0.1:3000/mcp'
```

```example
# partner: mcp list sailings
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'mcp-protocol-version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"rateninja_list_my_sailings","arguments":{"carrier":"MSC","originPort":"Shanghai","after":"2026-01-01","page":1,"pageSize":25}}}' \
  'http://127.0.0.1:3000/mcp'
```

```example
# partner: mcp get sailing
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'mcp-protocol-version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"rateninja_get_my_sailing","arguments":{"sailingId":"docs-sail-1"}}}' \
  'http://127.0.0.1:3000/mcp'
```

```example
# partner: mcp predictive
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'mcp-protocol-version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"rateninja_get_my_predictive_pricing","arguments":{"after":"2027-06-15","carrier":"MSC","originPort":"Shanghai","page":1,"pageSize":25}}}' \
  'http://127.0.0.1:3000/mcp'
```

```example
# partner: consents
curl -sS -o /dev/null -w '%{http_code}' \
  -b 'rate_ninja_session=YOUR_SESSION_COOKIE' \
  'http://127.0.0.1:3000/oauth/consents'
```

```example
# partner: consents customer
curl -sS -o /dev/null -w '%{http_code}' \
  -b 'rate_ninja_session=YOUR_CUSTOMER_SESSION_COOKIE' \
  'http://127.0.0.1:3000/oauth/consents'
```

```example
# partner: refresh
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Content-Type: application/json' \
  --data '{"grant_type":"refresh_token","refresh_token":"YOUR_REFRESH_TOKEN","client_id":"YOUR_REVOKE_CLIENT_ID","client_secret":"YOUR_REVOKE_CLIENT_SECRET"}' \
  'http://127.0.0.1:3000/oauth/token'
```

```example
# partner: delete consent
curl -sS -o /dev/null -w '%{http_code}' \
  -X DELETE \
  -b 'rate_ninja_session=YOUR_SESSION_COOKIE' \
  -H 'X-CSRF-Token: YOUR_CSRF_TOKEN' \
  'http://127.0.0.1:3000/oauth/consents/YOUR_REVOKE_CLIENT_ID'
```

```example
# partner: revoke
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Content-Type: application/json' \
  --data '{"client_id":"YOUR_REVOKE_CLIENT_ID","client_secret":"YOUR_REVOKE_CLIENT_SECRET","token":"YOUR_REVOKE_TOKEN"}' \
  'http://127.0.0.1:3000/oauth/revoke'
```


## Customer partner access

Customers use GET /api/partner/v1/me/available-rates (rates:read; MCP rateninja_list_available_rates) for current app-grid customer prices through active links. Expired rates are omitted, and meta.total counts current rates only. Filters carrier, originPort and destinationPort are case-insensitive exact matches; page and pageSize use the usual bounds. Fields are id, carrier, originPort, destinationPort, inlandDeliveryLocation, commodityType, contractOwner, ownerCompanyName, contractNumber, rate20D, rate40D, rate40HC, rateEffectiveDate, rateExpirationDate, `maxSlotsAllowed`, notes and `bookable`. A request may ask for at most `maxSlotsAllowed` slots, with 0 meaning the rate cannot be booked and `null` meaning there is no per-rate limit. `bookable` requires a slot limit other than 0, an unexpired rate (blank expiry or today UTC qualifies) and at least one price. Lists return { data, meta } with the allocation notice.

Customers use OAuth with `bookings:write` to call `POST /api/partner/v1/me/booking-requests` or MCP `rateninja_create_booking_request`. Both require `rateId`, `containerSize`, `slots` and the string `bookingCode`. A request above the rate's max slots, or any request when that max is 0, is `invalid_request` with `error_description` "This rate allows at most N slots per request." or "This rate has no slots available."; a `null` max keeps the 1 to 1000 rule. The API returns `201 { data, meta }`. A repeat create makes another request; clients should list before retrying. Customers list and read only their company requests with bookings:read through the existing booking routes and tools. Their view never includes the deciding user. Reads leave unread state unchanged; a new request is unread for the owner. Hidden rates and another customer's request ids return the same not_found as missing ids.

Read the current nine-character code from the [CloudBBS rn announcement](https://cloudbbs.ai/supa/rn). Each option 9 post rotates the code. RateNinja trims and compares codes case-insensitively and may cache the current code for up to 60 seconds. An omitted, blank or wrong code returns HTTP 403 `invalid_booking_code`. If RateNinja cannot read a valid code, it returns HTTP 503 `booking_code_unavailable`, even when the request omits the code. MCP includes the error in `result.structuredContent.error`. Website bookings use the signed-in session and require no code.

Customer rate and booking responses never receive base prices, margins or owner company ids. Customer REST sailing list rows match the session view, including its ownerCompanyId field. Owner rates, single sailings, predictive pricing, sailing date ranges, predictive date ranges and decisions return 403 owner_only to customer OAuth tokens. MCP sailing tools remain owner-only. Owners receive 403 customer_only on available-rates and create. MCP calls enforce company type before scopes and arguments; tools/list shows customers profile, the four current-rate reference lookups (rate-date-ranges, origin-ports, destination-ports, contract-owners), available rates, booking list, booking read, booking create and the five customer swarm tools. Owner discovery keeps the prior owner tools and adds the six reference lookups. Create annotations are readOnlyHint false, destructiveHint false and idempotentHint false; the tool changes data. The available-rates list is read-only. Company type is live on each call. Scopes remain independently required, and discovery advertises all five scopes. Connected apps lets both supported types list and revoke grants; revoked credentials stop working.

Current-rate reference lookups (rate-date-ranges, origin-ports, destination-ports, contract-owners) use the same linked-owner current-rate set as available-rates for customers and the owner's own current rates for owners. A rate is current when it is not soft-deleted and its expiration allows use today in UTC (blank expiration or expiring today qualifies); rates not yet effective are included. These responses never include prices. Each rate-date-range row includes `maxSlotsAllowedMin` and `maxSlotsAllowedMax` immediately after `rateCount`: the lowest and highest non-null max slots among the grouped rates, or null and null when every grouped rate is null.

### ForteL2 approval receipts

Newly approved bookings include an additive `receipt` object in the website, partner API,
and MCP booking results. Both the buyer and rate owner receive the object.

| Field | Meaning |
| --- | --- |
| `status` | `pending` while queued, `submitted` after broadcast, `confirmed` after a successful transaction receipt, or `failed` after retry exhaustion or reversion |
| `txHash` | Ethereum transaction hash once known, or JSON `null` |
| `receiptHash` | Keccak-256 digest of the version 1 booking receipt |
| `explorerUrl` | ForteL2 Sepolia transaction explorer URL once the transaction hash is known, or JSON `null` |

Approval returns as soon as the booking and receipt queue entry are committed. Read the
booking again to follow progress. A failed receipt leaves the booking approved. Pending
and declined bookings and approvals predating this feature omit `receipt`.

A buyer can reproduce the digest from `carrier`, `containerSize`, `customerPrice`,
`decidedAt`, `destinationPort`, `originPort`, `rateId`, booking `id` as `requestId`,
`slots`, `status`, and the constant `version: 1`. Use lexicographically sorted keys and
compact UTF-8 JSON. Apply Ethereum Keccak-256, compare the digest with `receiptHash`, and
check that the successful chain ID 852 transaction identified by `txHash` carries the
four-byte `RNR1` tag (`0x524e5231`) followed by that digest. See
[Verify a receipt](booking-requests.md#verify-a-receipt).

### Customer MCP swarm tools

| Tool | Scope | Use |
| --- | --- | --- |
| `rateninja_get_swarm_options` | `rates:read` | Check premium access, available lane windows, containers, limits and CSV columns. |
| `rateninja_list_swarms` | `rates:read` | Choose a saved company swarm. |
| `rateninja_start_swarm_run` | `rates:read`, plus `bookings:write` for `auto_book` booking lanes | Start by swarmId, or save and start a named definition with lanes or lanesCsv. `mode` is `auto_book` (default) or `recommend`. |
| `rateninja_get_swarm_run` | `rates:read` | Read progress and results by runId, or omit it for the newest company run. A `recommend` run adds `recommendations`. |
| `rateninja_cancel_swarm_run` | `bookings:write` | Request cancellation by runId. |

Discovery includes all five tools for every customer. Options returns enabled false
with contact information when premium access is disabled. Other swarm operations require
premium access. Ask the user for lanes, price ranges, booking permissions and total caps.
`mode` `auto_book` is the default. A booking-enabled auto_book start requires the current
bookingCode and `bookings:write`, and requests bookings within the caps without asking again.
`mode` `recommend` searches only. It stores every snapshot lane with booking off, including
cleared price and slot fields, so nothing from that run can book. A rate's own slot cap
still decides `bookable`. It needs no booking code, no `bookings:write`, and no caps or lane
prices. Booking fields sent on an inline definition are ignored. A saved swarm that allows
booking can still be started in `recommend`; the saved swarm is not changed. Every run
reads `mode` `recommend` or `auto_book`. A run stored without `mode` reads as `auto_book`.
CSV input accepts up to 100,000 bytes and 25 lanes.
Format errors use the website parser’s wording. Lane errors use server messages,
which can differ from wizard messages. Inspect problems for all affected rows.

Only one swarm runs per company. A run_active error identifies it by runId. If a new
definition was saved before the start failed, retry with the returned swarmId. A run
can take minutes. Call the progress tool after pollAfterSeconds and relay progress
each time. Polling ends when the interval is null.

On a `recommend` run the progress tool adds `recommendations`, `noRate`, `ratesReadAt`,
`final` and `nextStep`. An `auto_book` run does not. `recommendations` has one entry per
lane that currently has a rate, ordered by priority (`high`, then `normal`, then `low`)
and then `lanePosition`. The entry names the lane and the destination and sailing date its
latest completed search used. A failed or cancelled later attempt does not hide that
search. `agentChoice` is the rate id that search stored, or null.
`rates` holds at most five customer prices, lowest first, read at call time rather than
stored. The agent's choice is marked `recommended` and carries its `reason`. It stays in
the list when it is outside the five lowest, in the fifth place, and when it can no longer
be matched, with `bookable` false and `stillAvailable` false. A lane with no rate at all
is listed only in `noRate`, with the run's search words. `ratesReadAt.at` is the time of
the call and `ratesReadAt.note` says the choice is from the run while the other rates are
current. `final` is true once the run has ended. `nextStep` says to show the rates with
the recommendation marked and to call `rateninja_create_booking_request` for each rate the
user chooses, with that rate id, the container size, the slots the user gives and the
booking code. No price in `rates` is a base contract price.
