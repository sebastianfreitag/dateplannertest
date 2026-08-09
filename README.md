# Trip Planner

A single-page, dependency-free planner for multi-stop road trips. Enter your travel
window, add stops with a number of nights, and the trip renders as one continuous
bar where every night is the same number of pixels — two 2-night stops take exactly
the same space as one 4-night stop.

## Features

- **Set up** with a start and end date; the canvas shows how many nights are still unplanned.
- **Add stops** by city name, with autocomplete from the Open-Meteo geocoding API.
- **Proportional, gapless timeline** — blocks touch, so the bar reads as the trip itself.
- **Driving time and travel date** on each seam between two stops, routed via the public
  OSRM server (falls back to a straight-line estimate when routing is unreachable).
- **Tap a block** to change the city, add or remove nights, recolour it, or delete it —
  later stops shift up automatically.
- **Drag to reorder** using the numbered rail on the left (works with mouse, touch and pen);
  arrow keys with a modifier work too.
- **Route map** below the timeline: numbered circles per stop, edges between them. Uses
  Leaflet with OpenStreetMap tiles, with a built-in SVG map if that can't load.
- **Everything is saved in `localStorage`** — no accounts, no backend.
- Responsive and touch-first, with light and dark themes.

## Running locally

It's static — open `index.html`, or serve the folder:

```sh
npx http-server -p 8000 .
```

## Deployment

`.github/workflows/pages.yml` publishes the repository root to GitHub Pages on every
push to `main`. Enable it once under **Settings → Pages → Build and deployment →
Source: GitHub Actions**.

## Third-party services

| Purpose | Service | Key needed |
| --- | --- | --- |
| City search / geocoding | [Open-Meteo](https://open-meteo.com/en/docs/geocoding-api), Nominatim as backup | no |
| Driving time and distance | [OSRM](https://project-osrm.org) demo server | no |
| Map tiles | [OpenStreetMap](https://www.openstreetmap.org/copyright) via Leaflet | no |

Geocoding and routing results are cached in `localStorage`, so repeat views don't
re-query the APIs.
