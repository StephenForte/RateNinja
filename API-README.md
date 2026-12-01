# Rate Ninja API

The browser talks only to the same-origin endpoints below. Rate and sailing data are read from SQLite on the server. Do not expose the database file, session secret, or demo key to the browser.

There are three ways to read rates. The partner guide, `docs/partner-integration.md`, is the full OAuth and MCP reference. The samples there and the samples below use placeholders. They are not a company's private credentials.

| Access | Credential | What you get |
| --- | --- | --- |
| Same-origin session | HTTP-only cookie `rate_ninja_session` | Contract owners see their own base contract prices. Customers see each active linked owner's rates with that customer's margin |
| Demo API | Shared `X-API-Key` (`RATE_NINJA_API_KEY`) | Base contract prices for the demo database. This key is not a partner token and not a company's private key |
| Partner API and MCP | OAuth bearer token | Owners: base contract prices and predictive estimates. Customers: their own prices through active links |

A customer account can authorize the partner API and MCP for customer-priced rates and booking requests, and the REST API for sailing lists. Partner OAuth, bearer-authenticated partner calls, and `POST /mcp` run only when `PARTNER_OAUTH_ENABLED` allows them: `true` is on, `false` is off, and unset is on unless `NODE_ENV` is `production`. On 2026-10-13 the operator confirmed that production is running with the gate open.

`rate20D` is number or null (no price on file). `rate40D` is number or null (no price on file). `rate40HC` is number or null (no price on file). Each present price is a whole dollar. A stored 0 stays 0. A missing base stays null on a predictive estimate.

```json
{ "rate20D": 1000, "rate40D": null, "rate40HC": null }
```

## Authentication

`POST /api/auth/login` accepts JSON `username` and `password`. Success sets `rate_ninja_session` and returns `csrfToken` plus the public user (`username`, `companyName`, `companyType`, `permissions`, `companyContext`). Send `X-CSRF-Token` on later state-changing requests.

`POST /api/auth/logout` clears the cookie. `GET /api/session` returns the same public user and a fresh `csrfToken`.

Passwords are Argon2id hashes. Accounts without a hash cannot sign in until an administrator sets one.

Company type `Contract Owner` is a contract owner. Company type `Freight Forwarder/Customer` is a customer. Prices are not chosen by a client-supplied role.

## Session data

| Endpoint | Access | Purpose |
| --- | --- | --- |
| `GET /api/rates` | Signed-in user | Owners: own base rates. Customers: active linked owners, with that margin. Body `{ "rates": [...] }`. |
| `GET /api/rates/predictive?after=` | Signed-in user | Latest rate per route, then 5% per full 30-day period. `after` is `YYYY-MM-DD` and must be more than 90 UTC days ahead. Customers then get their margin. Rows are marked `predictive: true` and are not stored. |
| `GET /api/sailings?carrier=&originPort=&after=` | Signed-in user | All three query parameters are required. Match is case-insensitive exact, on the rows that account can see. The 400 text says "effective date"; the parameter name is `after`. |
| `GET /api/admin/customers` | Contract-owner administrator | Current customer list for this owner. |
| `PATCH /api/admin/customers/{id}/margins` | Contract-owner administrator | Sets this owner's margin for that customer. Requires `X-CSRF-Token`. |
| `GET /api/admin/companies` | Contract-owner administrator | Older list of customer companies and margin fields. Not a view filter. |
| `PATCH /api/admin/companies/{recordId}` | Contract-owner administrator | Older margin update for a customer already linked to this owner. Requires `X-CSRF-Token`. |
| `POST /api/admin/pull-forward/rates` | Contract-owner administrator | Copies a source date range of this owner's rates into a later target range. |
| `POST /api/admin/pull-forward/sailings` | Contract-owner administrator | Same pull-forward behavior for sailings. |

A system administrator uses these company routes only after selecting a contract-owner company. The server checks the session. It does not trust a role field in the body.

## Public demo API (v1)

`GET /api/v1` returns the name, version, and the three data paths. It does not check the demo key.

The three data routes require `X-API-Key`. A missing `RATE_NINJA_API_KEY` on the server is HTTP 500. A wrong key is HTTP 401 `A valid X-API-Key header is required.` The limit is 60 requests per 60-second window for the whole process. Over the limit: HTTP 429.

| Endpoint | Query parameters | Purpose |
| --- | --- | --- |
| `GET /api/v1/rates` | Optional `carrier`, `originPort`, `destinationPort`, `page`, `pageSize` | Case-insensitive substring filters. `page` defaults to 1 (ceiling 10000). `pageSize` defaults to 50 (ceiling 100). Base prices only. |
| `GET /api/v1/sailings` | Required `carrier`, `originPort`, `after` | Case-sensitive exact carrier and departure port. `departure` is greater than `after`. No pagination. |
| `GET /api/v1/predictive-pricing` | Required `carrier`, `originPort`, `after` | Case-sensitive exact carrier and origin. More than 90 days ahead. Latest rate per route, then 5% per full 30-day period, base price only. No pagination. Not stored. |

Missing `carrier`, `originPort`, or `after` on demo sailings or demo predictive pricing is HTTP 400 `Carrier, originPort, and after query parameters are required.`

For a local demo, open `/api-testbed.html` while the server is running. The testbed calls these v1 routes. It does not store a company credential.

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
- `GET /api/partner/v1/me/available-rates` returns the calling customer's prices through active links.
- `GET /api/partner/v1/me/sailings` requires `sailings:read` and accepts customer OAuth tokens
  as well as the buyer key. For a customer, `data` contains the same row objects as the session
  sailing list, restricted to active linked owners, with optional case-insensitive exact `carrier`
  and `originPort` filters and exclusive `after` date. Pagination uses `page` and `pageSize`
  (defaults 1 and 50, ceilings 10000 and 100), ordered by departure then id. The body is
  `{data, meta}` with total, page, pageSize, returned and the allocation notice.
  Owner response fields and ordering are unchanged. The single-sailing REST route and
  `rateninja_list_my_sailings` on MCP remain owner-only.

## Partner API and MCP

Contract owners authorize a registered OAuth client with PKCE S256. `POST /mcp` and `/api/partner/v1/me/*` then return that owner's base rates, sailings, and predictive estimates, and, with the booking scopes, that owner's booking requests. A booking response uses the customer price stored on the request, and the requester, and it does not include the base price. Customer accounts can authorize a partner for customer-priced rates, REST sailing lists, profile and booking requests. Customers can list, read and create their own booking requests on these routes. The demo key is not accepted on these routes.

Scopes are `profile:read`, `rates:read`, `sailings:read`, `bookings:read`, and `bookings:write`. Predictive pricing uses `rates:read`. `bookings:read` lists and reads booking requests. `bookings:write` lets owners approve or decline them (a final decision), and lets customers create requests. A read scope does not include the write. Discovery advertises only `profile:read`, `rates:read`, and `sailings:read`. The booking scopes are not advertised in discovery. A client must request them explicitly, for example with `scopes` in Cursor's `mcp.json` auth block, and the client must be allowed them. Profile, rate, sailing, and predictive tools stay read-only. Revoke from Connected apps (`DELETE /oauth/consents/{clientId}`) or `POST /oauth/revoke`.

Partner list defaults match the demo rate list: page 1, page size 50, ceilings 10000 and 100. Partner text filters are case-insensitive exact matches, not substrings. See `docs/partner-integration.md` for every tool, the coverage table, and the OAuth steps.

| Capability | API | MCP tool | Scope |
| --- | --- | --- | --- |
| Current subject and company | `GET /oauth/userinfo` | `rateninja_get_my_profile` | `profile:read` |
| Rate search and pagination | `GET /api/partner/v1/me/rates` | `rateninja_list_my_rates` | `rates:read` |
| One authorized rate | `GET /api/partner/v1/me/rates/{rateId}` | `rateninja_get_my_rate` | `rates:read` |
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

Supported MCP protocol versions are `2025-11-25` and `2025-03-26`. `2025-11-25` is the default.

## Samples

Same placeholders as the partner guide. `after=2027-06-15` must be more than 90 UTC days ahead of the day you run it.

```example
# readme: demo rates
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'X-API-Key: YOUR_DEMO_API_KEY' \
  'http://127.0.0.1:3000/api/v1/rates?carrier=MSC&originPort=Shanghai&destinationPort=Los%20Angeles&page=1&pageSize=25'
```

```example
# readme: demo sailings
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'X-API-Key: YOUR_DEMO_API_KEY' \
  'http://127.0.0.1:3000/api/v1/sailings?carrier=MSC&originPort=Shanghai&after=2026-01-01'
```

```example
# readme: demo predictive
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'X-API-Key: YOUR_DEMO_API_KEY' \
  'http://127.0.0.1:3000/api/v1/predictive-pricing?carrier=MSC&originPort=Shanghai&after=2027-06-15'
```

```example
# readme: session rates
curl -sS -o /dev/null -w '%{http_code}' \
  -b 'rate_ninja_session=YOUR_SESSION_COOKIE' \
  'http://127.0.0.1:3000/api/rates'
```

```example
# readme: session predictive
curl -sS -o /dev/null -w '%{http_code}' \
  -b 'rate_ninja_session=YOUR_SESSION_COOKIE' \
  'http://127.0.0.1:3000/api/rates/predictive?after=2027-06-15'
```

```example
# readme: session sailings
curl -sS -o /dev/null -w '%{http_code}' \
  -b 'rate_ninja_session=YOUR_SESSION_COOKIE' \
  'http://127.0.0.1:3000/api/sailings?carrier=MSC&originPort=Shanghai&after=2026-01-01'
```

```example
# readme: partner rates
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/api/partner/v1/me/rates?carrier=MSC&originPort=Shanghai&destinationPort=Los%20Angeles&effectiveDate=2026-06-01&page=1&pageSize=25'
```

```example
# readme: partner rate
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/api/partner/v1/me/rates/docs-rate-1'
```

```example
# readme: partner sailings
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/api/partner/v1/me/sailings?carrier=MSC&originPort=Shanghai&after=2026-01-01&page=1&pageSize=25'
```

```example
# readme: partner sailing
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/api/partner/v1/me/sailings/docs-sail-1'
```

```example
# readme: partner predictive
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  'http://127.0.0.1:3000/api/partner/v1/me/predictive-pricing?after=2027-06-15&carrier=MSC&originPort=Shanghai&page=1&pageSize=25'
```

```example
# readme: mcp predictive
curl -sS -o /dev/null -w '%{http_code}' \
  -H 'Authorization: Bearer YOUR_ACCESS_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'mcp-protocol-version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"rateninja_get_my_predictive_pricing","arguments":{"after":"2027-06-15","carrier":"MSC","originPort":"Shanghai","page":1,"pageSize":25}}}' \
  'http://127.0.0.1:3000/mcp'
```

## Data store

SQLite tables are created on server start if missing. A user belongs to one company. Margins are stored per contract-owner and customer company. Default path is `data/rateninja.db`, overridable with `SQLITE_DB_PATH`.


## Customer partner access

Customers use GET /api/partner/v1/me/available-rates (rates:read; MCP rateninja_list_available_rates) for app-grid customer prices through active links. Filters carrier, originPort and destinationPort are case-insensitive exact matches; page and pageSize use the usual bounds. Fields are id, carrier, originPort, destinationPort, inlandDeliveryLocation, commodityType, contractOwner, ownerCompanyName, contractNumber, rate20D, rate40D, rate40HC, rateEffectiveDate, rateExpirationDate, notes and bookable. bookable requires an unexpired rate (blank expiry or today UTC qualifies) and at least one price. Lists return { data, meta } with the allocation notice.

Customers use POST /api/partner/v1/me/booking-requests (bookings:write; MCP rateninja_create_booking_request) with { "rateId", "containerSize", "slots" }; the API returns 201 { data, meta }. A repeat create makes another request; clients should list before retrying. Customers list and read only their company requests with bookings:read through the existing booking routes and tools. Their view never includes the deciding user. Reads leave unread state unchanged; a new request is unread for the owner. Hidden rates and another customer's request ids return the same not_found as missing ids.

Customer rate and booking responses never receive base prices, margins or owner company ids. Customer REST sailing list rows match the session view, including its ownerCompanyId field. Owner rates, single sailings, predictive pricing, sailing date ranges, predictive date ranges and decisions return 403 owner_only to customer OAuth tokens. MCP sailing tools remain owner-only. Owners receive 403 customer_only on available-rates and create. MCP calls enforce company type before scopes and arguments; tools/list shows customers profile, the four current-rate reference lookups (rate-date-ranges, origin-ports, destination-ports, contract-owners), available rates, booking list, booking read and booking create. Owner discovery keeps the prior owner tools and adds the six reference lookups. Create annotations are readOnlyHint false, destructiveHint false and idempotentHint false; the tool changes data. The available-rates list is read-only. Company type is live on each call. Scopes remain independently required, and discovery still advertises only the three read scopes. Connected apps lets both supported types list and revoke grants; revoked credentials stop working.

## Swarm run notes

`GET /api/swarm-runs/{id}` and `GET /api/admin/swarm-runs/{id}` include `notes` and `refusedBookings` on the run, oldest first. A note is `{ at, note }`. A refused booking is `{ at, lanePosition, rateId, reason }`. A run with none of either has empty arrays. `GET /api/swarm-runs` and `GET /api/admin/swarm-runs?companyId=` do not include those fields. Access is unchanged: another company gets the same 404 as a missing run.

## Automatic pull-forward (D-079)

`GET /api/admin/v1/data/auto-pull-forward` previews the job for every contract owner.
`POST /api/admin/v1/data/auto-pull-forward` runs it. Both require `X-Admin-API-Key`
and use the shared admin API rate limit. POST accepts an empty body or `{}` with
no query parameters.

Both return HTTP 200 with `{ today, owners }`. Each owner entry has `ownerId`
and `status` (`planned`, `completed`, `skipped`, or `failed`). A plan or
completed run includes `anchorDate`, `window`, `fillRange`, and `rates` and
`sailings` objects with `copied` and `replaced` counts. Ranges use inclusive
UTC `start` and `end` dates. A successful POST includes an `operationId`
for each dataset that changed rows. If there are no source sailings, `fillRange`
is null and the sailings object reports `reason: "no_sailings"`.

The rate window begins the day after the anchor or today, whichever is later.
The end is the day before the same day in the next month. If that month lacks
that day, use its last day as the anniversary and subtract one day. For
example, a 31 January 2027 start ends on 27 February 2027. The sailings fill
can begin before the rate window to cover days following the last departure,
starting no earlier than today. The job also fills empty days between today and
the last pre-window departure. Each day copies the most recent matching weekday
with live sailings in the preceding 56 days, including days filled in this run.
Both responses include `sailings.gapDaysFilled`, the number of days filled before
`fillRange`, and `sailings.emptyDays`, all remaining empty dates from today
through the window end in order. Gap copies belong to the same Undo operation.

An owner can be skipped for `no_rates`, `recent_run` (automatic operation
less than 24 hours ago), or `beyond_limit` (the window ends more than 90 UTC
days ahead). An owner with `status: "failed"` rolled back its changes. Other
owners can still complete. GET does not write any data or audit events.
`Admin → Data` history lists each recorded operation under **Automatic pull-forward**.
A planned or completed owner also includes `benchmarks`: `lanesPriced`,
`lanesKept` (`none` and `tooOld`), and `oldestAsOf` (the oldest benchmark date
used, or null). The rates data operation stores the same counts. With an empty
benchmark table every copied lane is counted as `none` and prices stay as copied.

## Rate benchmarks (D-080)

`GET /api/admin/v1/data/rate-benchmarks` lists stored rows, sorted by origin
then destination. `PUT` on the same path replaces the lanes named in
`{ "rows": [ ... ] }` and leaves every other lane in place. Both require
`X-Admin-API-Key`. A session cookie is not accepted. PUT writes one audit
event, `admin_rate_benchmarks_write`, whose detail is the row count only.

Each row is `originPort`, `destinationPort`, `rate20d`, `rate40d`, `rate40hc`,
`asOf`, and `source`. Ports are non-empty text and match without regard to
case. A rate is null or a number greater than 0 and at most 1000000, and at
least one rate is required. `asOf` is a real `YYYY-MM-DD` date that is not in
the future. `source` is text of at most 200 characters; it is a label, not a
named market index. One request may not name a lane twice and may not contain
more than 5000 rows. If any row is refused, nothing is written. The error
names the row.

The numbers below are invented examples:

```json
{
  "rows": [{
    "originPort": "Port Example",
    "destinationPort": "Port Sample",
    "rate20d": 111,
    "rate40d": null,
    "rate40hc": 333,
    "asOf": "2026-11-01",
    "source": "example-fixture"
  }]
}
```

When the automatic pull-forward copies a lane, a benchmark is usable when its
ports match and `asOf` is at most 45 days before the run date (UTC). For each
container size, the copy's price becomes `round(benchmark × price / mean)`,
where the mean is that size across the lane's copied rates that have a price.
A null benchmark for that size, no priced rates, or a mean of 0 keeps the
copied prices. A null price stays null. A lane with no row, or a row older
than 45 days, keeps its prices. The figures live in the database only.
