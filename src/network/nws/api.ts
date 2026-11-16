import { fetchJSON } from "../util";

export const NWS_BASE_URL = "https://api.weather.gov";

// leave as GeoJSON; JSON-LD is messier and sometimes omits coordinates
export function fetchNWS(path: string) {
    return fetchJSON(NWS_BASE_URL + path);
}