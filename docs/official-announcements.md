# Official announcements: source, client contract, deployment

## What feeds the game

The existing admin route `POST /api/admin/v1/announcements/create` accepts
multipart `title`, `body`, optional PNG/JPEG `image`, and optional
`targetAccountIds` (JSON array/comma list). It writes the shared D1 `announcement`
table and sends `AnnouncementUpdate` through notify. Authorization is either
`X-Admin-Key`, an owner game JWT, or an owner website Bearer session (see
`requireAdminKey` in API `routes/admin.ts`). List/delete are sibling routes.

The banner read `/api/announcement/v1/get` merges D1 with API's static
`announcements.json`. The watch Official tab also fetches the separate Cards
service `/iam/me/channels/Announcements`; that route and its API alias previously
returned `[]` regardless of the published rows. NS explicitly advertises Cards
as `https://cards.ripo-ripoteam.workers.dev`.

No Firestore document, Firebase setting, channel creation, or additional admin
publish is necessary for these existing rows. Firestore is used for optional
image blob bytes, not the IAM message list. The old Showdown bootstrap translator
has an unrelated `/api/announcement/v1` empty stub; it does not serve the
NS-advertised 2026 Cards endpoint. WWW's repository app is also distinct from the
currently deployed Next website at flux.sitey.my.

## Verified 2026 contract

Evidence: rrflux GitHub Actions artifact **15892617213**, `duo2026-dump`, created
2026-12-04. Its `alloc_22233550000.bin` contains the relocated metadata; its nested
`GameAssembly.mem.zip` contains `GameAssembly.mem.dll`, image base
`0x7FFD33DB0000`. No launcher or patch source was changed.

Recovered tables in the metadata allocation:

- strings: 193276; type definitions: 7816412, 88-byte records
- methods: 17820620, 36-byte records; fields: 32607888, 12-byte records
- properties: 15504144, 20-byte records
- field defaults: 7099112; compressed default values: 14401000
- string literals: 51733832, 8-byte length/offset pairs; literal bytes: 40356944

`RecNet.Interfaces.dll` types 46398/46401/46402 are `InAppMessageDTO`,
`InAppMessageContentType`, and `InAppMessageChannel`. The enum defaults decode to
ContentBlock=1, Announcements=1; PlatformMask.All=-1. `ContentBlock` (46390) has
Title, Body, ImageNames, Buttons, TrackingCategory, Layout, TextSize,
TitleTextPlacement, HeaderOverride.

Crucially, inspecting DTO names alone is insufficient: the public ContentBlock
getter is derived, while its serialized source property was renamed internally.
The generated formatter `Utf8Json.Formatters.RecNet.LKHLKQQZDAM` is type 19053 in
`RecNet.Runtime.dll`: constructor method 126613/token 0x06000273 at RVA
0x94C3D40; Serialize 126614 at 0x94C3660; Deserialize 126615 at 0x94C3080.
Its encoded string-literal references establish these accepted wire names:

```
MessageId (string), SenderMessageId (string), IsBroadcast (bool),
PlatformTypeMask (int), Priority (int), SentAt (DateTime), IsRead (bool),
Channel (enum), ContentType (enum), Content (string)
```

The formatter accepts Pascal/camel/lower-case variants. It reads Content as a
string; the DTO's post-deserialization method 316140 decodes that JSON text into
a ContentBlock for ContentType=1. Sending the banner DTO or a nested object under
Content would not satisfy this contract. InAppMessage MessageId is a **string**,
so the full stored announcement id is preserved without int32 overflow. The old
banner surface still uses its existing int32 mapping.

The adapter selects active D1 rows only, filters targeted rows using the JWT
account id, emits JSON text for Content, and sets private/no-store on both
hosts. Unknown channels and unavailable/missing storage return `[]`.

Read state (2026-12-31): per-player `announcement_view` rows. Serving the
Official channel to a signed-in player records the served announcements as
viewed; the first serve reports `IsRead: false`, later serves `IsRead: true`,
and the announcement stays listed in Official until an admin deletes it
(delete clears view rows too). Home banners (`/api/announcement/v1/get`)
exclude viewed announcements. Explicit dismissal: `POST
/api/announcement/v1/viewed` (api) and `POST|PUT /iam/me/messages/:id/read`
(api + cards). Anonymous reads create nothing.

## Production evidence before this adapter deploy

2026-12-16, NS-advertised hosts, standard curl requests:

- Settings health: 200, 130 ms; unauthenticated GET/PUT settings: 401, ~100 ms,
  private/no-store. No unauthorized setting was created.
- Announcement banners: 200, 304 ms, private/no-store; custom rows
  `Welcome To Flux Rec`, mapped IDs 1996071717 and 978230447, already present.
- Cards and API IAM Announcements: 200 `[]`.
- Unauthenticated admin list: 401 `{"success":false,"error":"unauthorized"}`.

Used the workflow's designated FluxTester42 account (21) for reversible settings
checks. JWT stayed in process memory; no credential/token was saved. Settings
PUT FluxSyncVerification=on: 200/589 ms; immediate GET: 200/216 ms, value on.
PUT off: 200/566 ms; GET: 200/129 ms, value off. Cleanup DELETE: 200/516 ms.

A separate real authenticated SignalR socket on notify `/hub/v1`, with JSON
handshake, observed the following after a settings write:

```
PUT /playersettings: 200 at 602 ms
SignalR at 606 ms:
{"type":1,"target":"Notification","arguments":["{\"Id\":\"PlayerSettings.Refresh\",\"Msg\":{}}"]}
GET /playersettings: 200, FluxSyncVerification=socket-probe
DELETE /playersettings key=FluxSyncVerification: 200
```

This verifies production write/read and notification delivery, not a visual
render in a running game. No production outage was induced. Rejecting/hanging
hub tests locally verify 503 + Retry-After: 2, saved KV, and no refresh.

## Router deployment and live acceptance

Merge the announcements follow-up commit and dispatch deploy-workers with
`workers=cards,api` against the existing workers.dev target. Cards now requires
`DB` bound to the shared recflare D1 through the existing `RECFLARE_D1` deploy
variable; its existing JWT Secrets Store stays shared. No migrations are needed.
Workflow files, launcher, and patch-2026 remain untouched.

Verify both advertised Cards and API `/iam/me/channels/Announcements` return
nonempty arrays containing the two existing custom titles, Content is a JSON
string, ContentType/Channel are 1, and responses are private/no-store. Reopen
watch Notifications -> Official in a 2026 client and check those titles/images.
For a target-only test, publish through the existing admin API with
`targetAccountIds=[<test-account-id>]` and compare authenticated versus anonymous
reads; never publish a global test announcement merely to verify the adapter.
The IAM payload is grounded in the recovered native serializer; visual acceptance
still requires a deployed worker and game client.
