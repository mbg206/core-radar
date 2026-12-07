export async function fetchOK(url: RequestInfo) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Got response code ${res.status} while fetching: ${url}`);
    return res;
}

export async function fetchJSON(url: RequestInfo) {
    const res = await fetchOK(url);
    return await res.json();
}

export abstract class Poller {
    controller = new AbortController();
    timeout: number
    start: () => Promise<void>

    constructor(interval: number, handler: (data: any) => void | Promise<void>) {
        this.start = () => this.pollerFetch()
            .then(async (data) => {
                if (this.controller.signal.aborted) return;
                await handler(data);
            })
            .catch(e => {
                if (this.controller.signal.aborted) return;
                console.error(e);
            })
            .finally(() => {
                if (this.controller.signal.aborted) return;
                this.timeout = setTimeout(this.start, interval)
            });
    }
    
    stop() {
        this.controller.abort();
        clearTimeout(this.timeout);
    }

    abstract pollerFetch(): Promise<any>
}


type FetchRequestObj = {req: Request, isJSON: boolean};
type FetchRequestData = string | FetchRequestObj;

function toReqObj(data: FetchRequestData, signal: AbortSignal): FetchRequestObj {
    if (typeof data == "string") {
        return {req: new Request(data, {signal}), isJSON: true};
    }
    return data;
}

export class FetchPoller extends Poller {
    private requests: FetchRequestObj[];
    private isArray: boolean;
    constructor(interval: number, url: FetchRequestData | FetchRequestData[], handler: (data: any) => void) {
        super(interval, handler);
        
        if (Array.isArray(url)) {
            this.requests = url.map((u) => toReqObj(u, this.controller.signal));
            this.isArray = true;
        }
        else {
            this.requests = [toReqObj(url, this.controller.signal)];
            this.isArray = false;
        }
        this.start();
    }
    
    async pollerFetch(): Promise<any> {
        const fetches = this.requests.map(data => fetchOK(data.req));
        const ress = await Promise.all(fetches);
        const res = await Promise.all(ress.map((res, i) => this.requests[i].isJSON ? res.json() : res.text()));
        if (!this.isArray) return res[0];
        return res;
    }
}

export const SECONDS = 1 * 1000;
export const MINUTES = 1 * 60 * 1000;