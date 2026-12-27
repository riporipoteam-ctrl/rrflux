# audit7 deploy workflow + rooms routes
--- deploy-workers.yml inputs/head
name: Deploy Workers

on:
  workflow_dispatch:
    inputs:
      workers:
        description: 'Comma-separated worker dirs to deploy (default: auth,accounts,rooms,econ,api,lists,discovery,clubs,cdn,img,match,commerce,ai,ns,link,cards,playersettings,notify)'
        required: false
        default: 'auth,accounts,rooms,econ,api,lists,discovery,clubs,cdn,img,match,commerce,ai,chat,ns,link,cards,playersettings,notify'
      target:
        description: "Deploy target: 'workers-dev' deploys to <name>.workers.dev; 'custom-domain' deploys onto <subdomain>.recflare.net (the client-facing hosts)"
        required: false
        default: 'workers-dev'
  # A merged backend fix is not finished while the live Worker is still running
  # yesterday's bundle. Deploy the same known worker set after relevant main changes.
  push:
    branches: [main]
    paths:
      - 'server/apps/api/**'
      - 'server/apps/ai/**'
      - 'server/apps/chat/**'
      - 'server/apps/accounts/**'
      - 'server/apps/auth/**'
      - 'server/apps/cdn/**'
      - 'server/apps/clubs/**'
      - 'server/apps/commerce/**'
      - 'server/apps/econ/**'
      - 'server/apps/img/**'
      - 'server/apps/rooms/**'
      - 'server/apps/lists/**'
      - 'server/apps/match/**'
      - 'server/apps/discovery/**'
      - 'server/apps/ns/**'
      - 'server/apps/notify/**'
      - 'server/apps/playersettings/**'
      - 'server/apps/link/**'
      - 'server/apps/cards/**'     
      - 'server/packages/domain/**'
      - 'server/packages/jwt/**'
      - 'server/packages/tools/**'

jobs:
  deploy:
    name: Deploy Workers to Cloudflare
    runs-on: ubuntu-latest
    timeout-minutes: 60
    defaults:
      run:
        working-directory: server
    env:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      RECFLARE_DOMAIN: ${{ secrets.RECFLARE_DOMAIN }}
      # Pushes use the same workers.dev target as the existing manual default.
      # The endpoint account has no recflare.net zone, so don't silently switch to custom domains.
      RECFLARE_WORKERS_DEV: ${{ (github.event_name == 'push' || inputs.target == 'workers-dev') && secrets.RECFLARE_WORKERS_DEV || '' }}
      RECFLARE_D1: ${{ secrets.RECFLARE_D1 }}
      RECFLARE_KV: ${{ secrets.RECFLARE_KV }}
      RECFLARE_SECRETS_STORE: ${{ secrets.RECFLARE_SECRETS_STORE }}
      RECFLARE_STARTING_TOKENS: ${{ secrets.RECFLARE_STARTING_TOKENS }}
      RECFLARE_MAX_ACCOUNTS_PER_PLATFORM_ID: ${{ secrets.RECFLARE_MAX_ACCOUNTS_PER_PLATFORM_ID }}
      RECFLARE_MAX_ACCOUNTS_PER_IP: ${{ secrets.RECFLARE_MAX_ACCOUNTS_PER_IP }}
      # RECFLARE_TACHYON_HOST_PORT (the static Tachyon pool) is deliberately NOT passed any
      # more: it held the dead playit tunnel (147.185.221.214:17346). The match worker serves
      # the cloud relay's heartbeated address only (see apps/match/src/tachyon-relay.ts); a
      # static host needs TACHYON_HOST_PORT + TACHYON_STATIC_FALLBACK=on set deliberately.

    steps:
      - uses: actions/checkout@v5
        with:
          fetch-depth: 0

      - name: Install pnpm
        uses: pnpm/action-setup@v4
        with:
          version: 10.14.0

      - name: Install Node
        uses: actions/setup-node@v6
        with:
          node-version: 24

--- rooms route lines
1195:					(c.req.path === '/rooms' || /^\/rooms\/[0-9]+$/.test(c.req.path))
1218:		'/rooms',
1269:		'/rooms/search',
1309:		'/rooms/autocomplete_search',
1352:		'/rooms/hot',
1389:		'/rooms/curated_playlists',
1417:		'/rooms/carousel/rising',
1445:		'/rooms/carousel/:slug',
1516:		'/rooms/base',
1541:		'/rooms/recommendations',
1625:		'/rooms/bulk',
1688:		'/rooms/bulk',
1753:		'/roomserver/rooms/createdby/me',
1768:		'/rooms/ownedby/me',
1788:		'/rooms/createdby/me',
1812:		'/rooms/contributedby/me',
1870:		'/rooms/ownedby/:accountId{[0-9]+}',
1927:		'/rooms/favoritedby/me',
1951:		'/rooms/visitedby/me',
1978:		'/rooms/visitedby/:playerId{[0-9]+}',
2012:		'/rooms/:roomId{[0-9]+}/boosts/:playerId{[0-9]+}/count',
2048:		'/rooms/:roomId{[0-9]+}/interactionby/me',
2076:		'/rooms/:roomId{[0-9]+}/interactionby/me/cheer',
2102:		'/rooms/:roomId{[0-9]+}/interactionby/me/cheer',
2126:		'/rooms/:roomId{[0-9]+}/interactionby/me/favorite',
2152:		'/rooms/:roomId{[0-9]+}/interactionby/me/favorite',
2181:		'/rooms/:roomId{[0-9]+}/clone',
2250:		'/rooms/:roomId{[0-9]+}/description',
2305:		'/rooms/:roomId{[0-9]+}/name',
2400:		'/rooms/:roomId{[0-9]+}/tags',
2488:		'/rooms/:roomId{[0-9]+}/image',
2551:		'/rooms/:roomId{[0-9]+}',
2618:		'/rooms/:roomId{[0-9]+}/roles',
2659:		'/rooms/:roomId{[0-9]+}/roles/:accountId{[0-9]+}',
2786:		'/rooms/:roomId{[0-9]+}/creator',
2856:		'/rooms/:roomId{[0-9]+}/roles/:accountId{[0-9]+}/invite',
2922:		'/rooms/:roomId{[0-9]+}/bans',
2978:		'/rooms/:roomId{[0-9]+}/bans/history',
3062:		'/rooms/:roomId{[0-9]+}/bans',
3233:		'/rooms/:roomId{[0-9]+}/bans/:playerId{[0-9]+}/isBanned',
3270:		'/rooms/:roomId{[0-9]+}/bans/bulk',
3341:		'/rooms/:roomId{[0-9]+}/bans/:playerId{[0-9]+}',
3385:		'/rooms/:roomId{[0-9]+}/leaderboards/:leaderboardId{[0-9]+}',
3448:		'/rooms/:roomId{[0-9]+}/leaderboards/:leaderboardId{[0-9]+}',
3491:		'/rooms/:roomId{[0-9]+}/warning',
3541:		'/rooms/:roomId{[0-9]+}/cloning',
3588:		'/rooms/:roomId{[0-9]+}/restrictions',
3644:		'/rooms/:roomId{[0-9]+}/loadscreen',
3696:		'/rooms/:roomId{[0-9]+}/accessibility',
3747:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/saves',
3814:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/saves/no_unity_assets',
3872:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/saves/:saveId{[0-9]+}',
3921:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/data',
4022:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/modify',
4112:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/publish_save',
4187:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/accessibility',
4249:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/permissions',
4309:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}/clone',
4358:		'/rooms/:roomId{[0-9]+}/subrooms',
4410:		'/rooms/:roomId{[0-9]+}/subrooms/:subRoomId{[0-9]+}',

--- rooms ?id= handling
186:function firstId(idParam: string): number | undefined {
1231:				stringQuery('id', 'Room id (comma-separated; the first valid one is used)'),
1241:			const idParam = c.req.query('id')
1244:				return c.json("Either 'id' or 'name' query parameter is required", 400)
1249:			const id = idParam ? firstId(idParam) : undefined
1636:				stringQuery('id', 'Room ids — repeated `id` fields, comma-separated, or both'),
1652:			const idParams = c.req.queries('id') ?? []
1655:				return c.json("Either 'id' or 'name' query parameter is required", 400)
1720:			const ids = field('id').flatMap(allIds)
3007:					name: 'id',
3024:			const playerId = Number.parseInt(c.req.query('id') ?? '', 10)

--- rooms detail route block
line=
1203:	.get(
1217:	.get(
1268:	.get(
1308:	.get(
1351:	.get(
1388:	.get(
1416:	.get(
1444:	.get(
1515:	.get(
1540:	.get(
1580:	.get(
1624:	.get(
1752:	.get(
1767:	.get(
1787:	.get(
1811:	.get(
1843:	.get(
1869:	.get(
1902:	.get(
1926:	.get(
1950:	.get(
1977:	.get(
2011:	.get(
2047:	.get(
2617:	.get(
2921:	.get(
2977:	.get(
3181:	.get(
3232:	.get(
3746:	.get(
3813:	.get(
3871:	.get(
4461:	.get(
4485:	.get(
4510:	.get(
4529:	.get(
4548:	.get(
4584:	.get(
4615:	.get(
4640:app.get(
