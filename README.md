# Property Risk Lookup (static web app)

## What it does
- Geocodes an address (OpenStreetMap Nominatim)
- Finds nearest:
  - fire hydrant (`emergency=fire_hydrant`)
  - fire station (`amenity=fire_station`)
  - body of water (`natural=water`, `waterway=*`)
- Best-effort inferences:
  - “Subdivision?” based on nearby `place=suburb/neighbourhood` and `landuse=residential`
  - “Gated community?” based on nearby `barrier=gate` / `access=private`
  - “Property size” if Nominatim returns a polygon (area computed locally)
- Saves previous searched addresses (local browser storage) and shows them as a list.

## How to run
1. Open `index.html` in your browser:
   - `C:\Users\JimmyJohn\Desktop\fire-risk-app\index.html`

That’s it — no installs required.

## Notes / limitations
- OpenStreetMap coverage varies by city/county. Hydrants, parcels, and gates may be missing.
- If you do many searches quickly, Nominatim/Overpass may rate-limit you. Wait a bit and retry.

