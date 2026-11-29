# Postman collections

One collection per app, acting out its functions as named users. Local stack only: runs create real rows in the dev
database.

| Collection | API | Journeys (folders, in order) |
|---|---|---|
| `ditf-web-portal` | public :9096 | Nusrat books fair tickets; Tanvir adds bus seats; Salma's payment fails then succeeds; Imran finds a lost ticket |
| `ditf-client-portal` | admin :9097 | Admin (people, wallet, coupons, referrals, stalls, staff cards, bulk tickets, search, dashboard); admin staff; QR staff; ticket generator |
| `ditf-mobile-app` | admin :9097 | Karim sells tickets; an agent with no balance; Rahim scans at the gate; a QR scanner |

## Run

```powershell
.\scripts\dev.ps1 up -MockPayments     # stack and mocks
.\postman\run.ps1                      # all three with newman;  -Only web|client|mobile
```

Needs `newman` (`npm i -g newman`).

The environment file holds the API encryption key, so it is not in git: `node postman/build.mjs` (or `run.ps1`) creates it
from the `dg-tms-api` submodule.

In the Postman app: import the three `*.postman_collection.json` files and `ditf-local.postman_environment.json`, select
**DITF Local**, then use **Run collection**. Sending requests one by one also works: run `00 Setup` first, then a folder
from the top. Requests that wait for a ticket or batch retry only in a collection run; when sending by hand, send again.

## Writing and reading payloads

Type plain JSON; never encrypt anything yourself.

| You want to | Do this |
|---|---|
| Change a POST payload | Edit the **Body** tab |
| Change a GET query | Edit the **Params** tab (`requested_data` holds plain JSON where the API wants it encrypted) |
| Read the reply | Open the response's **Visualize** tab (the Body tab shows what came over the wire, encrypted for some endpoints) |

Values like `{{uuid}}`, `{{random8}}`, `{{now+86400}}` and `{{ean13:cashBarcode}}` are filled in when you send; replace any
of them with your own value. New requests added inside a collection are encrypted and decrypted the same way.

- Requests named `Setup:` or in `00 Setup` use the back office to prepare data; the app itself does not make them.
- `KNOWN:` requests assert current behaviour that looks like a defect.
- The collections refuse any API or mock URL that is not `localhost` / `127.0.0.1`.

## Change

Edit `src/*.mjs` and run `node postman/build.mjs`. It overwrites the JSON files (edits made inside Postman are lost) and
fails if an endpoint an app calls has no request.
