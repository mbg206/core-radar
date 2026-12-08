import { FeatureCollection, MultiPolygon, Polygon } from "geojson";
import { Geom, union } from "polyclip-ts";
import { ALERTS_SOURCE, clearGeoJSONSource } from "../../map/map";
import { fetchJSON, FetchPoller, Poller, SECONDS } from "../util";
import { NWS_BASE_URL } from "./api";
import { CRConfig } from "../../config";

// currently does NOT fetch all offshore/marine alerts...hopefully will be added to the NWS API soon(ish)
let alertPoller: Poller;
let pollerStopTimeout: number = null;
let alerts: FeatureCollection;

const MAP_REF_BASE = "https://mapservices.weather.noaa.gov/static/rest/services/nws_reference_maps/nws_reference_map/MapServer";
const IEM_API_BASE = "https://mesonet.agron.iastate.edu/api/1";


// key = zone IDs, prepended with 'f' if fire zone
const ZONE_GEOMETRY_CACHE = new Map<string, number[][][][]>();
export function clearGeometryCache() {
    ZONE_GEOMETRY_CACHE.clear();
}
function checkCacheSize() {
    if (ZONE_GEOMETRY_CACHE.size < (CRConfig.HIGH_QUALITY_GEOMETRY ? 5_000 : 10_000)) {
        return;
    }

    const keys = Array.from(ZONE_GEOMETRY_CACHE.keys());
    for (let i = 0; i < 1000; i++) {
        ZONE_GEOMETRY_CACHE.delete(keys[i]);
    }
}

function getZoneKey(url: string): string {
    const split = url.indexOf('/', 30);
    const type = url.slice(30, split);
    const zone = url.slice(split + 1);
    return type == "fire" ? 'f'+zone : zone;
}
function putZoneCache(key: string, geometry: Polygon | MultiPolygon) {
    const coords = geometry.type == "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    ZONE_GEOMETRY_CACHE.set(key, coords);
}

async function fetchZoneGeometry(keys: Iterable<string>) {
    // group needed requests by type for batching
    
    const zones = [];
    const counties = [];
    const fireZones = [];

    for (const key of keys) {
        if (key.charAt(0) == 'f') {
            fireZones.push(key);
        }
        else if (key.charAt(2) == 'C') {
            counties.push(key);
        }
        else {
            zones.push(key);
        }
    }

    // fetch geometry

    const reqs: Promise<any>[] = [];
    for (let i = 0; i < zones.length; i += 200) {
        const slice = zones.slice(i, i+200);
        // we don't know if it's a forecast, coastal, or offshore zone...
        reqs.push(fetchJSON(`${MAP_REF_BASE}/8/query?f=geojson&outSR=4326&outFields=state_zone&where=state_zone%20IN%20(%27${slice.map(s => s.slice(0, 2) + s.slice(3)).join("%27%2C%27")}%27)`));
        reqs.push(fetchJSON(`${MAP_REF_BASE}/5/query?f=geojson&outSR=4326&outFields=id&where=id%20IN%20(%27${slice.join("%27%2C%27")}%27)`));
        reqs.push(fetchJSON(`${MAP_REF_BASE}/6/query?f=geojson&outSR=4326&outFields=id&where=id%20IN%20(%27${slice.join("%27%2C%27")}%27)`));
    }
    for (let i = 0; i < counties.length; i += 200) {
        const slice = counties.slice(i, i+200);
        reqs.push(fetchJSON(`${MAP_REF_BASE}/2/query?f=geojson&outSR=4326&outFields=state,fips*&where=fips%20IN%20(%27${slice.map(s => FIPS_STATE_CODES.get(s.slice(0, 2)) + s.slice(3)).join("%27%2C%27")}%27)`));
    }
    const reqsEnd = reqs.length - 1;
    for (let i = 0; i < fireZones.length; i += 200) {
        const slice = fireZones.slice(i, i+200);
        reqs.push(fetchJSON(`${MAP_REF_BASE}/9/query?f=geojson&outSR=4326&outFields=state_zone&where=state_zone%20IN%20(%27${slice.map(s => s.slice(1, 3) + s.slice(4)).join("%27%2C%27")}%27)`));
    }

    // put fetched geometry in cache

    const ress = await Promise.allSettled(reqs);
    for (let i = 0; i < ress.length; i++) {
        const data = ress[i];
        if (data.status == "rejected") {
            console.error("Failed to request zone polygons!");
            continue;
        }

        const features = data.value.features;
        if (features.length == 0) {
            continue;
        }
        if ("state_zone" in features[0].properties) for (const f of features) {
            // *could* swap state_zone for state and zone, but this uses less bandwidth?
            const key = f.properties.state_zone.slice(0, 2) + 'Z' + f.properties.state_zone.slice(2);
            putZoneCache((i > reqsEnd) ? 'f'+key : key, f.geometry);
        }
        else if ("id" in features[0].properties) for (const f of features) {
            putZoneCache(f.properties.id, f.geometry);
        }
        else for (const f of features) { // counties
            const key = f.properties.state + 'C' + f.properties.fips.slice(-3);
            putZoneCache(key, f.geometry);
        }
    }
}

async function fetchZoneGeometrySimple(keys: Iterable<string>) {
    const states = new Set();
    const fireStates = new Set();
    for (const key of keys) {
        const isFire = key.charAt(0) == 'f';
        const state = isFire ? key.slice(1, 3) : key.slice(0, 2);
        (isFire ? fireStates : states).add(state);
    }

    const reqs: Promise<any>[] = [];
    states.forEach(state => reqs.push(fetchJSON(`${IEM_API_BASE}/nws/ugcs.geojson?state=${state}`)));
    fireStates.forEach(state => reqs.push(fetchJSON(`${IEM_API_BASE}/nws/ugcs.geojson?state=${state}&just_firewx=true`)));

    const ress = await Promise.allSettled(reqs);

    for (let i = 0; i < ress.length; i++) {
        const data = ress[i];
        if (data.status == "rejected") {
            console.error("Failed to request zone polygons!");
            continue;
        }

        const isFire = i >= states.size;
        for (const feature of data.value.features) {
            const ugc = feature.properties.ugc;
            const key = isFire ? 'f' + ugc : ugc;
            putZoneCache(key, feature.geometry);
        }
    }
}

async function handleAlertData(data: FeatureCollection) {
    if (data.features.length == alerts?.features.length) {
        let difference = false;
        for (let i = 0; i < data.features.length; i++) {
            // TODO could same features be returned in different orders?
            if (data.features[i].properties.id != alerts.features[i].properties.id) {
                difference = true;
                break;
            }
        }
        if (!difference) {
            return;
        }
    }

    alerts = data;

    // fill geometry from cache; find what needs fetched

    const keyReqs = new Set<string>();
    const refreshes: [string, any][] = [];
    for (const feature of data.features) {
        // fix colors
        const color = getAlertColor(feature.properties.event);
        feature.properties.fill = color;

        const r = parseInt(color.slice(1, 3), 16);
        const g = parseInt(color.slice(3, 5), 16);
        const b = parseInt(color.slice(5, 7), 16);
        const rs = Math.floor(r / 2).toString(16).padStart(2, '0');
        const gs = Math.floor(g / 2).toString(16).padStart(2, '0');
        const bs = Math.floor(b / 2).toString(16).padStart(2, '0');
        feature.properties.stroke = `#${rs}${gs}${bs}`;

        if (feature.geometry != null) {
            continue;
        }
        
        // create geometry from cached zone data
        feature.geometry = {
            type: "MultiPolygon",
            coordinates: []
        }

        const keys: string[] = feature.properties.affectedZones.map(getZoneKey);
        for (const key of keys) {
            const cached = ZONE_GEOMETRY_CACHE.get(key);
            if (cached != undefined) {
                feature.geometry.coordinates.push(...cached);
                continue;
            }

            keyReqs.add(key);
            refreshes.push([key, feature.geometry.coordinates]);
        }
    }

    if (CRConfig.HIGH_QUALITY_GEOMETRY) {
        await fetchZoneGeometry(keyReqs);
    }
    else {
        await fetchZoneGeometrySimple(keyReqs);
    }
    checkCacheSize();

    // add fetched geometry to needed coordinates lists

    for (const [key, coordinates] of refreshes) {
        const cached = ZONE_GEOMETRY_CACHE.get(key);
        if (cached !== undefined) {
            coordinates.push(...cached);
        }
        else console.error("ZONE NOT FOUND: " + key);
    }

    for (const feature of data.features) {
        const geometry = feature.geometry as MultiPolygon;
        geometry.coordinates = union(geometry.coordinates as Geom);
    }

    ALERTS_SOURCE().setData(data);
}

export function startAlertPoller() {
    if (pollerStopTimeout != null) {
        clearTimeout(pollerStopTimeout);
        return;
    }

    alertPoller = new FetchPoller(30 * SECONDS, NWS_BASE_URL + "/alerts/active?status=actual", handleAlertData);
}

export function stopAlertPoller() {
    pollerStopTimeout = setTimeout(() => {
        alertPoller.stop();
        clearGeoJSONSource(ALERTS_SOURCE());
        pollerStopTimeout = null;
    }, 20000);
}


// https://www.weather.gov/help-map/
function getAlertColor(name: string) {
    switch (name) {
        case "Tsunami Warning":
            return "#FD6347";
        case "Tornado Warning":
            return "#FF0000";
        case "Extreme Wind Warning":
            return "#FF8C00";
        case "Severe Thunderstorm Warning":
            return "#FFA500";
        case "Flash Flood Warning":
            return "#8B0000";
        case "Flash Flood Statement":
            return "#8B0000";
        case "Severe Weather Statement":
            return "#00FFFF";
        case "Shelter In Place Warning":
            return "#FA8072";
        case "Evacuation Immediate":
            return "#7FFF00";
        case "Civil Danger Warning":
            return "#FFB6C1";
        case "Nuclear Power Plant Warning":
            return "#4B0082";
        case "Radiological Hazard Warning":
            return "#4B0082";
        case "Hazardous Materials Warning":
            return "#4B0082";
        case "Fire Warning":
            return "#A0522D";
        case "Civil Emergency Message":
            return "#FFB6C1";
        case "Law Enforcement Warning":
            return "#C0C0C0";
        case "Storm Surge Warning":
            return "#B524F7";
        case "Hurricane Force Wind Warning":
            return "#CD5C5C";
        case "Hurricane Warning":
            return "#DC143C";
        case "Typhoon Warning":
            return "#DC143C";
        case "Special Marine Warning":
            return "#FFA500";
        case "Blizzard Warning":
            return "#FF4500";
        case "Snow Squall Warning":
            return "#C71585";
        case "Ice Storm Warning":
            return "#8B008B";
        case "Heavy Freezing Spray Warning":
            return "#00BFFF";
        case "Winter Storm Warning":
            return "#FF69B4";
        case "Lake Effect Snow Warning":
            return "#008B8B";
        case "Dust Storm Warning":
            return "#FFE4C4";
        case "Blowing Dust Warning":
            return "#FFE4C4";
        case "High Wind Warning":
            return "#DAA520";
        case "Tropical Storm Warning":
            return "#B22222";
        case "Storm Warning":
            return "#9400D3";
        case "Tsunami Advisory":
            return "#D2691E";
        case "Tsunami Watch":
            return "#FF00FF";
        case "Avalanche Warning":
            return "#1E90FF";
        case "Earthquake Warning":
            return "#8B4513";
        case "Volcano Warning":
            return "#2F4F4F";
        case "Ashfall Warning":
            return "#A9A9A9";
        case "Flood Warning":
            return "#00FF00";
        case "Coastal Flood Warning":
            return "#228B22";
        case "Lakeshore Flood Warning":
            return "#228B22";
        case "Ashfall Advisory":
            return "#696969";
        case "High Surf Warning":
            return "#228B22";
        case "Extreme Heat Warning":
            return "#C71585";
        case "Tornado Watch":
            return "#FFFF00";
        case "Severe Thunderstorm Watch":
            return "#DB7093";
        case "Flash Flood Watch":
            return "#2E8B57";
        case "Gale Warning":
            return "#DDA0DD";
        case "Flood Statement":
            return "#00FF00";
        case "Extreme Cold Warning":
            return "#0000FF";
        case "Freeze Warning":
            return "#483D8B";
        case "Red Flag Warning":
            return "#FF1493";
        case "Storm Surge Watch":
            return "#DB7FF7";
        case "Hurricane Watch":
            return "#FF00FF";
        case "Hurricane Force Wind Watch":
            return "#9932CC";
        case "Typhoon Watch":
            return "#FF00FF";
        case "Tropical Storm Watch":
            return "#F08080";
        case "Storm Watch":
            return "#FFE4B5";
        case "Tropical Cyclone Local Statement":
            return "#FFE4B5";
        case "Winter Weather Advisory":
            return "#7B68EE";
        case "Avalanche Advisory":
            return "#CD853F";
        case "Cold Weather Advisory":
            return "#AFEEEE";
        case "Heat Advisory":
            return "#FF7F50";
        case "Flood Advisory":
            return "#00FF7F";
        case "Coastal Flood Advisory":
            return "#7CFC00";
        case "Lakeshore Flood Advisory":
            return "#7CFC00";
        case "High Surf Advisory":
            return "#BA55D3";
        case "Dense Fog Advisory":
            return "#708090";
        case "Dense Smoke Advisory":
            return "#F0E68C";
        case "Small Craft Advisory":
            return "#D8BFD8";
        case "Brisk Wind Advisory":
            return "#D8BFD8";
        case "Hazardous Seas Warning":
            return "#D8BFD8";
        case "Dust Advisory":
            return "#BDB76B";
        case "Blowing Dust Advisory":
            return "#BDB76B";
        case "Lake Wind Advisory":
            return "#D2B48C";
        case "Wind Advisory":
            return "#D2B48C";
        case "Frost Advisory":
            return "#6495ED";
        case "Freezing Fog Advisory":
            return "#008080";
        case "Freezing Spray Advisory":
            return "#00BFFF";
        case "Low Water Advisory":
            return "#A52A2A";
        case "Local Area Emergency":
            return "#C0C0C0";
        case "Winter Storm Watch":
            return "#4682B4";
        case "Rip Current Statement":
            return "#40E0D0";
        case "Beach Hazards Statement":
            return "#40E0D0";
        case "Gale Watch":
            return "#FFC0CB";
        case "Avalanche Watch":
            return "#F4A460";
        case "Hazardous Seas Watch":
            return "#483D8B";
        case "Heavy Freezing Spray Watch":
            return "#BC8F8F";
        case "Flood Watch":
            return "#2E8B57";
        case "Coastal Flood Watch":
            return "#66CDAA";
        case "Lakeshore Flood Watch":
            return "#66CDAA";
        case "High Wind Watch":
            return "#B8860B";
        case "Extreme Heat Watch":
            return "#800000";
        case "Extreme Cold Watch":
            return "#5F9EA0";
        case "Freeze Watch":
            return "#00FFFF";
        case "Fire Weather Watch":
            return "#FFDEAD";
        case "Extreme Fire Danger":
            return "#E9967A";
        case "911 Telephone Outage":
            return "#C0C0C0";
        case "Coastal Flood Statement":
            return "#6B8E23";
        case "Lakeshore Flood Statement":
            return "#6B8E23";
        case "Special Weather Statement":
            return "#FFE4B5";
        case "Marine Weather Statement":
            return "#FFDAB9";
        case "Air Quality Alert":
            return "#808080";
        case "Air Stagnation Advisory":
            return "#808080";
        case "Hazardous Weather Outlook":
            return "#EEE8AA";
        case "Hydrologic Outlook":
            return "#90EE90";
        case "Short Term Forecast":
            return "#98FB98";
        case "Administrative Message":
            return "#C0C0C0";
        case "Test":
            return "#F0FFFF";
        case "Child Abduction Emergency":
            return "#FFFFFF";
        case "Blue Alert":
            return "#FFFFFF";
        default:
            return "#CCAACC";
    }
}

// https://en.wikipedia.org/wiki/Federal_Information_Processing_Standard_state_code
const FIPS_STATE_CODES = new Map([
    ["AL", "01"],
    ["AK", "02"],
    ["AS", "60"],
    ["AZ", "04"],
    ["AR", "05"],
    ["CA", "06"],
    ["CO", "08"],
    ["CT", "09"],
    ["DE", "10"],
    ["DC", "11"],
    ["FL", "12"],
    ["FM", "64"],
    ["GA", "13"],
    ["GU", "66"],
    ["HI", "15"],
    ["ID", "16"],
    ["IL", "17"],
    ["IN", "18"],
    ["IA", "19"],
    ["KS", "20"],
    ["KY", "21"],
    ["LA", "22"],
    ["ME", "23"],
    ["MH", "68"],
    ["MD", "24"],
    ["MA", "25"],
    ["MI", "26"],
    ["MN", "27"],
    ["MS", "28"],
    ["MO", "29"],
    ["MT", "30"],
    ["NE", "31"],
    ["NV", "32"],
    ["NH", "33"],
    ["NJ", "34"],
    ["NM", "35"],
    ["NY", "36"],
    ["NC", "37"],
    ["ND", "38"],
    ["MP", "69"],
    ["OH", "39"],
    ["OK", "40"],
    ["OR", "41"],
    ["PW", "70"],
    ["PA", "42"],
    ["PR", "72"],
    ["RI", "44"],
    ["SC", "45"],
    ["SD", "46"],
    ["TN", "47"],
    ["TX", "48"],
    ["UM", "74"],
    ["UT", "49"],
    ["VT", "50"],
    ["VA", "51"],
    ["VI", "78"],
    ["WA", "53"],
    ["WV", "54"],
    ["WI", "55"],
    ["WY", "56"]
]);