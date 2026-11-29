# METAR API

Small Node.js API that fetches METAR from AviationWeather and returns XML with METAR text in a `raw_text` tag, converting `Qxxxx` to inHg code `Axxxx`.

Source API: https://aviationweather.gov/data/api/#schema

## Run

```bash
npm start
```

Server starts on `http://localhost:3000`.

## Deploy To Railway

1. Push this folder to a GitHub repository.
2. In Railway, create a new project and choose **Deploy from GitHub repo**.
3. Select your repository.
4. Railway will detect Node.js and use `npm start`.
5. After deploy, your public URL will be shown in Railway.

`PORT` is provided automatically by Railway, and this API already uses `process.env.PORT`.

The map uses OpenStreetMap and Esri public tile services, so no map API key is required.

## Endpoint

`GET /metar?ids=MDSD,MDPC&format=xml`

Example response:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<response>
  <query_ids>MDSD,MDPC</query_ids>
  <source>https://aviationweather.gov/data/api/#schema</source>
  <metar>
    <icao>MDSD</icao>
    <raw_text>MDSD 280000Z 15006KT 9999 SCT018 BKN300 27/24 A2994</raw_text>
  </metar>
  <metar>
    <icao>MDPC</icao>
    <raw_text>MDPC 280000Z 11008KT 9999 FEW020 26/24 A2992</raw_text>
  </metar>
</response>
```

## Plugin sync (`/sync/*`)

Shared state for the Santo Domingo FIR EuroScope plugin, so every controller running it works from the same picture (see `sync.js`):

- **Presence**: each plugin sends `POST /sync/heartbeat` every ~3 s with its callsign, position ID, the airport responsibility chains from its ESE and its EuroScope active runways. The reply is the whole snapshot.
- **Auto-SID handler**: per airport, the first position in the chain (DEL, GND, TWR owners: TWR, APP, CTR…) held by a controller whose plugin is connected.
- **Runways**: only the airport's handler publishes them; everyone else's plugin follows them (`live: true`).
- **Holds** (`PUT|DELETE /sync/holds/:callsign`) and **arrival-sequence promotions** (`PUT /sync/promotions/:icao/:callsign`, `n: 0` clears). Writers must have a live heartbeat. Entries are dropped when the pilot leaves VATSIM or after 3 h.
- **Squawks** (`POST /sync/squawk` body `{callsign, category, current, exclude, by}`): one allocator for every plugin. Categories and blocks: `IFR` 4001–4077/4101–4177/1101–1177, `VFR` 1201–1277, `LOCAL` 1517–1577, `MILITARY` 1501–1516 (octal, no `xx00` codes). A code is free when no other flight has it reserved here, no other pilot on the VATSIM network squawks or has it assigned, and it isn't in `exclude` (codes the caller's EuroScope sees in use). `current` is kept when it's free. Reservations last while the pilot is on the network (+30 min, max 3 h).
- **Distributed Text Markers** (`POST /sync/markers` body `{lat, lon, lines, by}` → `{id}`, `DELETE /sync/markers/:id?by=CS`): up to 100 markers of up to 3 lines × 12 characters, shown on every plugin's radar screen. Any connected controller can delete any marker. They are dropped when the last connected controller goes away.
- **SID suggestions** (`PUT /sync/suggestions/:callsign` body `{adep, rwy, sid, route, by}`, `DELETE /sync/suggestions/:callsign?by=CS`, `GET /sync/suggestions`): the airport handler's plugin posts the SID / route for the runway in use instead of amending the flight plan; the flight strips server reads them and shows them on departure strips. Expire after 2 h.
- `GET /sync/state` shows the current snapshot.
- `GET /sync/overview` is the same plus responsibility chains, timestamps and who set what. The website's **Plugin sync** tab (`/#sync`) shows it live (every 5 s) and draws the text markers on the map; if `SYNC_KEY` is set it asks for the key once and keeps it in the browser.

State is in memory only (a redeploy rebuilds it from the next heartbeats).

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `SYNC_KEY` | unset (open) | If set, every `/sync` request needs header `X-Sync-Key: <key>`. Plugins read the key from `SantoDomingoFIR_sync.key` next to the DLL. |
| `SYNC_VERIFY_VATSIM` | on | Heartbeats only from callsigns online as VATSIM controllers. `0` for sweatbox / local testing. |

# metarconverter
