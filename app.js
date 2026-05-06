/* global window, document, fetch */

const APP_VERSION = "1.0.0";
const HISTORY_KEY = "propertyRisk.history.v1";

const el = (id) => document.getElementById(id);

function makeId() {
  try {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
  } catch {
    // ignore
  }
  return "id-" + Math.random().toString(16).slice(2) + "-" + Date.now().toString(16);
}

function setStatus(message, kind = "info") {
  const s = el("status");
  s.textContent = message || "";
  s.classList.toggle("error", kind === "error");
}

function showResults(show) {
  el("results").classList.toggle("hidden", !show);
}

function fmtMeters(m) {
  if (m == null || !Number.isFinite(m)) return "—";
  if (m < 1000) return `${Math.round(m)} m (${(m / 1609.344).toFixed(2)} mi)`;
  return `${(m / 1000).toFixed(2)} km (${(m / 1609.344).toFixed(2)} mi)`;
}

function haversineMeters(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLon / 2);
  const h = s1 * s1 + Math.cos(lat1) * Math.cos(lat2) * s2 * s2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function approxPolygonAreaMeters2(coordsRing) {
  // coordsRing: [ [lon,lat], ... ] (usually closed)
  // Equirectangular projection around ring centroid; OK for small polygons.
  if (!Array.isArray(coordsRing) || coordsRing.length < 3) return null;
  const pts = coordsRing.map(([lon, lat]) => ({ lon, lat }));
  const lat0 =
    pts.reduce((sum, p) => sum + p.lat, 0) / (pts.length || 1);
  const lon0 =
    pts.reduce((sum, p) => sum + p.lon, 0) / (pts.length || 1);

  const mPerDegLat = 111132.954; // approx
  const mPerDegLon = 111132.954 * Math.cos((lat0 * Math.PI) / 180);

  const xy = pts.map((p) => ({
    x: (p.lon - lon0) * mPerDegLon,
    y: (p.lat - lat0) * mPerDegLat,
  }));

  let area2 = 0;
  for (let i = 0; i < xy.length; i++) {
    const j = (i + 1) % xy.length;
    area2 += xy[i].x * xy[j].y - xy[j].x * xy[i].y;
  }
  return Math.abs(area2) / 2;
}

function areaFromGeoJSON(geojson) {
  if (!geojson || typeof geojson !== "object") return null;
  const t = geojson.type;
  const toArea = (ring) => approxPolygonAreaMeters2(ring);

  if (t === "Polygon") {
    const rings = geojson.coordinates;
    if (!Array.isArray(rings) || rings.length === 0) return null;
    const outer = toArea(rings[0]);
    if (outer == null) return null;
    const holes = rings
      .slice(1)
      .map(toArea)
      .filter((x) => x != null)
      .reduce((a, b) => a + b, 0);
    return Math.max(0, outer - holes);
  }

  if (t === "MultiPolygon") {
    const polys = geojson.coordinates;
    if (!Array.isArray(polys)) return null;
    let total = 0;
    for (const poly of polys) {
      if (!Array.isArray(poly) || poly.length === 0) continue;
      const outer = toArea(poly[0]);
      if (outer == null) continue;
      const holes = poly
        .slice(1)
        .map(toArea)
        .filter((x) => x != null)
        .reduce((a, b) => a + b, 0);
      total += Math.max(0, outer - holes);
    }
    return total || null;
  }

  return null;
}

function fmtArea(areaM2) {
  if (areaM2 == null || !Number.isFinite(areaM2) || areaM2 <= 0) return "Unknown";
  const acres = areaM2 / 4046.8564224;
  if (acres < 1) return `${Math.round(areaM2)} m² (${acres.toFixed(2)} acres)`;
  return `${acres.toFixed(2)} acres (${areaM2.toFixed(0)} m²)`;
}

function parseOverpassElements(json) {
  const els = json && json.elements;
  if (!Array.isArray(els)) return [];
  return els;
}

function elementDisplayName(elx) {
  const tags = elx && elx.tags;
  if (!tags) return null;
  return (
    tags.name ||
    tags.operator ||
    tags.brand ||
    tags.ref ||
    tags.description ||
    null
  );
}

function elementCenter(elx) {
  if (elx == null) return null;
  if (typeof elx.lat === "number" && typeof elx.lon === "number") {
    return { lat: elx.lat, lon: elx.lon };
  }
  if (elx.center && typeof elx.center.lat === "number" && typeof elx.center.lon === "number") {
    return { lat: elx.center.lat, lon: elx.center.lon };
  }
  return null;
}

function elementClosestDistanceMeters(origin, elx) {
  // For nodes: direct.
  // For ways/relations with geometry: use nearest vertex.
  const c = elementCenter(elx);
  let best = c ? haversineMeters(origin, c) : Infinity;

  const geom = elx && elx.geometry;
  if (Array.isArray(geom) && geom.length) {
    for (const p of geom) {
      if (typeof p.lat !== "number" || typeof p.lon !== "number") continue;
      const d = haversineMeters(origin, { lat: p.lat, lon: p.lon });
      if (d < best) best = d;
    }
  }
  return Number.isFinite(best) ? best : null;
}

function nearestElement(origin, elements) {
  let best = null;
  let bestD = Infinity;
  for (const e of elements) {
    const d = elementClosestDistanceMeters(origin, e);
    if (d != null && d < bestD) {
      best = e;
      bestD = d;
    }
  }
  return best ? { element: best, meters: bestD } : null;
}

async function geocodeAddress(address) {
  const url = new URL("https://nominatim.openstreetmap.org/search");
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("q", address);
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("limit", "1");
  url.searchParams.set("polygon_geojson", "1");

  const res = await fetch(url.toString(), {
    headers: {
      // Nominatim policy recommends identifying your app; browser controls UA.
      "Accept": "application/json",
    },
  });
  if (!res.ok) throw new Error(`Geocoding failed (${res.status})`);
  const data = await res.json();
  if (!Array.isArray(data) || data.length === 0) return null;
  const top = data[0];
  const lat = Number(top.lat);
  const lon = Number(top.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return {
    lat,
    lon,
    displayName: top.display_name || address,
    geojson: top.geojson || null,
    type: top.type || null,
    class: top.class || null,
    osmType: top.osm_type || null,
  };
}

async function overpassQuery(query) {
  const res = await fetch("https://overpass-api.de/api/interpreter", {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=UTF-8" },
    body: query,
  });
  if (!res.ok) throw new Error(`Overpass error (${res.status})`);
  return await res.json();
}

async function lookupNearby(origin) {
  const { lat, lon } = origin;

  // Keep queries lightweight to avoid timeouts.
  const hydrantRadiusM = 3000;
  const stationRadiusM = 8000;
  const waterRadiusM = 8000;
  const contextRadiusM = 1500;
  const gateRadiusM = 800;

  const qHydrants = `
[out:json][timeout:25];
(
  node["emergency"="fire_hydrant"](around:${hydrantRadiusM},${lat},${lon});
);
out tags center;`;

  const qStations = `
[out:json][timeout:25];
(
  node["amenity"="fire_station"](around:${stationRadiusM},${lat},${lon});
  way["amenity"="fire_station"](around:${stationRadiusM},${lat},${lon});
  relation["amenity"="fire_station"](around:${stationRadiusM},${lat},${lon});
);
out tags center;`;

  const qWater = `
[out:json][timeout:25];
(
  way["natural"="water"](around:${waterRadiusM},${lat},${lon});
  relation["natural"="water"](around:${waterRadiusM},${lat},${lon});
  way["waterway"="riverbank"](around:${waterRadiusM},${lat},${lon});
  relation["waterway"="riverbank"](around:${waterRadiusM},${lat},${lon});
  way["waterway"="river"](around:${waterRadiusM},${lat},${lon});
  relation["waterway"="river"](around:${waterRadiusM},${lat},${lon});
);
out tags center geom;`;

  const qContext = `
[out:json][timeout:25];
(
  node["place"~"^(suburb|neighbourhood|quarter)$"](around:${contextRadiusM},${lat},${lon});
  way["landuse"="residential"](around:${contextRadiusM},${lat},${lon});
  relation["landuse"="residential"](around:${contextRadiusM},${lat},${lon});
  way["residential"="yes"](around:${contextRadiusM},${lat},${lon});
  relation["residential"="yes"](around:${contextRadiusM},${lat},${lon});
);
out tags center;`;

  const qGates = `
[out:json][timeout:25];
(
  node["barrier"="gate"](around:${gateRadiusM},${lat},${lon});
  way["barrier"="gate"](around:${gateRadiusM},${lat},${lon});
  node["access"="private"]["barrier"](around:${gateRadiusM},${lat},${lon});
  way["access"="private"]["barrier"](around:${gateRadiusM},${lat},${lon});
);
out tags center;`;

  const [hydrants, stations, water, context, gates] = await Promise.all([
    overpassQuery(qHydrants),
    overpassQuery(qStations),
    overpassQuery(qWater),
    overpassQuery(qContext),
    overpassQuery(qGates),
  ]);

  return {
    hydrants: parseOverpassElements(hydrants),
    stations: parseOverpassElements(stations),
    water: parseOverpassElements(water),
    context: parseOverpassElements(context),
    gates: parseOverpassElements(gates),
  };
}

function inferSubdivision(contextElements) {
  const placeNodes = contextElements.filter((e) => e.type === "node" && e.tags && e.tags.place);
  const residentialAreas = contextElements.filter(
    (e) => (e.type === "way" || e.type === "relation") && e.tags && (e.tags.landuse === "residential" || e.tags.residential === "yes")
  );

  const names = [];
  for (const p of placeNodes) {
    const n = elementDisplayName(p);
    if (n) names.push(n);
  }

  const hasResidentialArea = residentialAreas.length > 0;
  const hasNamedPlace = names.length > 0;

  if (hasResidentialArea && hasNamedPlace) {
    return {
      label: "Likely (OSM suburb/neighborhood + residential landuse nearby)",
      details: names.slice(0, 3).join(", "),
      confidence: "medium",
    };
  }
  if (hasResidentialArea) {
    return {
      label: "Possibly (residential landuse nearby)",
      details: null,
      confidence: "low",
    };
  }
  if (hasNamedPlace) {
    return {
      label: "Possibly (near named suburb/neighborhood)",
      details: names.slice(0, 3).join(", "),
      confidence: "low",
    };
  }
  return { label: "Unknown", details: null, confidence: "low" };
}

function inferGated(gateElements) {
  const gates = gateElements.filter((e) => e.tags && (e.tags.barrier === "gate" || e.tags.gate === "yes"));
  const privateBarriers = gateElements.filter((e) => e.tags && e.tags.access === "private");

  if (gates.length >= 2 || (gates.length >= 1 && privateBarriers.length >= 1)) {
    return { label: "Possibly (nearby gates/private access mapped in OSM)", confidence: "low" };
  }
  if (gates.length === 1) {
    return { label: "Unclear (a gate is mapped nearby)", confidence: "low" };
  }
  return { label: "No strong signal (no nearby gates found)", confidence: "low" };
}

function pickWaterLabel(elx) {
  const tags = elx.tags || {};
  const name = elementDisplayName(elx);
  if (name) return name;
  if (tags.natural === "water") return "Water (unnamed)";
  if (tags.waterway) return `Waterway (${tags.waterway})`;
  return "Water feature (unnamed)";
}

function historyLoad() {
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed;
  } catch {
    return [];
  }
}

function historySave(items) {
  window.localStorage.setItem(HISTORY_KEY, JSON.stringify(items));
}

function historyUpsert(entry) {
  const items = historyLoad();
  const normalized = (entry.address || "").trim().toLowerCase();
  const existingIdx = items.findIndex((x) => (x.address || "").trim().toLowerCase() === normalized);
  const now = Date.now();
  const next = {
    id: existingIdx >= 0 ? items[existingIdx].id : makeId(),
    address: entry.address,
    displayName: entry.displayName || entry.address,
    lat: entry.lat,
    lon: entry.lon,
    ts: now,
  };
  if (existingIdx >= 0) items.splice(existingIdx, 1);
  items.unshift(next);
  const capped = items.slice(0, 50);
  historySave(capped);
  return capped;
}

function historyClear() {
  historySave([]);
}

function renderHistory(filterText = "") {
  const list = el("historyList");
  const empty = el("historyEmpty");
  list.innerHTML = "";

  const items = historyLoad();
  const f = (filterText || "").trim().toLowerCase();
  const filtered = f
    ? items.filter((x) => (x.address || "").toLowerCase().includes(f) || (x.displayName || "").toLowerCase().includes(f))
    : items;

  empty.style.display = filtered.length ? "none" : "block";

  for (const item of filtered) {
    const li = document.createElement("li");
    li.className = "historyItem";

    const main = document.createElement("div");
    main.className = "historyMain";

    const addr = document.createElement("div");
    addr.className = "historyAddr";
    addr.textContent = item.address;

    const meta = document.createElement("div");
    meta.className = "historyMeta";
    const dt = new Date(item.ts);
    meta.textContent = `${dt.toLocaleString()} • ${item.lat.toFixed(5)}, ${item.lon.toFixed(5)}`;

    main.appendChild(addr);
    main.appendChild(meta);

    const right = document.createElement("div");
    right.className = "actions";

    const pill = document.createElement("span");
    pill.className = "pill";
    pill.textContent = "Use";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn subtle";
    btn.textContent = "Lookup";
    btn.addEventListener("click", () => {
      el("addressInput").value = item.address;
      el("searchForm").dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    });

    right.appendChild(btn);
    right.appendChild(pill);

    li.appendChild(main);
    li.appendChild(right);
    list.appendChild(li);
  }
}

function setResultText(id, text) {
  el(id).textContent = text;
}

function setBusy(busy) {
  el("searchBtn").disabled = busy;
  el("addressInput").disabled = busy;
}

async function runLookup(address) {
  setBusy(true);
  showResults(false);
  setStatus("Geocoding address…");

  try {
    const geo = await geocodeAddress(address);
    if (!geo) {
      setStatus("No geocoding result found. Try adding city + state.", "error");
      return;
    }

    const origin = { lat: geo.lat, lon: geo.lon };
    historyUpsert({ address, displayName: geo.displayName, lat: geo.lat, lon: geo.lon });
    renderHistory(el("historyFilter").value || "");

    setResultText("resolvedLocation", `${geo.displayName} (${geo.lat.toFixed(6)}, ${geo.lon.toFixed(6)})`);

    // Property size from Nominatim polygon if present (best effort).
    const areaM2 = areaFromGeoJSON(geo.geojson);
    setResultText("propertySizeResult", areaM2 ? fmtArea(areaM2) : "Unknown (no parcel/polygon returned)");

    setStatus("Querying nearby map data (hydrants, fire stations, water)…");
    const nearby = await lookupNearby(origin);

    const nearestHydrant = nearestElement(origin, nearby.hydrants);
    if (!nearestHydrant) {
      setResultText("hydrantResult", "Not found in OSM within 3 km");
    } else {
      const nm = elementDisplayName(nearestHydrant.element);
      const extra = nm ? ` • ${nm}` : "";
      setResultText("hydrantResult", `${fmtMeters(nearestHydrant.meters)}${extra}`);
    }

    const nearestStation = nearestElement(origin, nearby.stations);
    if (!nearestStation) {
      setResultText("stationResult", "Not found in OSM within 8 km");
    } else {
      const nm = elementDisplayName(nearestStation.element);
      const extra = nm ? ` • ${nm}` : "";
      setResultText("stationResult", `${fmtMeters(nearestStation.meters)}${extra}`);
    }

    const nearestWater = nearestElement(origin, nearby.water);
    if (!nearestWater) {
      setResultText("waterResult", "Not found in OSM within 8 km");
    } else {
      const label = pickWaterLabel(nearestWater.element);
      setResultText("waterResult", `${fmtMeters(nearestWater.meters)} • ${label}`);
    }

    const subdiv = inferSubdivision(nearby.context);
    setResultText(
      "subdivisionResult",
      subdiv.details ? `${subdiv.label} • ${subdiv.details}` : subdiv.label
    );

    const gated = inferGated(nearby.gates);
    setResultText("gatedResult", gated.label);

    setStatus("");
    showResults(true);
    el("dataNotes").textContent =
      "Notes: Hydrants/parcels/gates aren’t mapped everywhere in OpenStreetMap, so “not found” can mean missing data.";
  } catch (e) {
    setStatus(e && e.message ? e.message : "Lookup failed.", "error");
  } finally {
    setBusy(false);
  }
}

function init() {
  el("searchForm").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const address = (el("addressInput").value || "").trim();
    if (!address) return;
    await runLookup(address);
  });

  el("historyFilter").addEventListener("input", () => {
    renderHistory(el("historyFilter").value || "");
  });

  el("clearHistoryBtn").addEventListener("click", () => {
    historyClear();
    renderHistory(el("historyFilter").value || "");
    setStatus("History cleared.");
    window.setTimeout(() => setStatus(""), 1200);
  });

  renderHistory("");
  setStatus(`Ready. Version ${APP_VERSION}.`);
  window.setTimeout(() => setStatus(""), 1200);
}

document.addEventListener("DOMContentLoaded", init);

