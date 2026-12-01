/**
 * Cookie fixture server for the crawl() target tests.
 *
 * A plain `node:http` server on 127.0.0.1 that speaks just enough cookie
 * semantics to observe what crawl()'s shared jar puts on the wire: it issues
 * `Set-Cookie` headers verbatim from the query string and echoes the raw
 * `cookie` request header back. Every request is recorded with the raw header
 * block so tests can assert on SERVER-OBSERVED bytes rather than on values the
 * test itself arranged.
 *
 * Two independent instances (A and B) let a test prove host isolation without
 * DNS: both bind 127.0.0.1 on ephemeral ports, so the URL hostname is the only
 * thing that differs between origins.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

/** One request as the server observed it. */
export interface ObservedRequest {
    readonly method: string;
    /** Pathname + query of the request line. */
    readonly path: string;
    /** The raw `cookie` request header, or undefined when none was sent. */
    readonly cookieHeader: string | undefined;
    /** Flat `[name, value, name, value, …]` block exactly as it arrived. */
    readonly rawHeaders: readonly string[];
    /** Wall-clock arrival time (ms), for ordering assertions. */
    readonly receivedAt: number;
}

/** Read the flat raw header block off an incoming request. */
function rawHeadersOf(req: IncomingMessage): string[] {
    return [...req.rawHeaders];
}

/** Mutable port holder: the bound port is only known after `listen`. */
interface PortHolder {
    port: number;
}

/**
 * A cookie fixture server. Start with {@link startCookieServer}; stop with
 * {@link CookieServer.close}.
 */
export class CookieServer {
    private readonly observed: ObservedRequest[] = [];

    private constructor(
        private readonly server: Server,
        private readonly ports: PortHolder,
    ) {}

    /** The ephemeral port the server bound. */
    get port(): number {
        return this.ports.port;
    }

    /** Base URL using the 127.0.0.1 literal host. */
    get baseUrl(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    /** Every observed request, in arrival order. */
    get observations(): readonly ObservedRequest[] {
        return this.observed;
    }

    /** Observations whose pathname (ignoring query) equals `pathname`. */
    observationsFor(pathname: string): readonly ObservedRequest[] {
        return this.observed.filter((o) => o.path.split("?")[0] === pathname);
    }

    /** The most recent observation for a pathname, or undefined. */
    lastFor(pathname: string): ObservedRequest | undefined {
        const matches = this.observationsFor(pathname);
        return matches.at(-1);
    }

    /** Drop recorded observations (between crawls against the same server). */
    clear(): void {
        this.observed.length = 0;
    }

    /** Stop listening and drop any lingering connections. */
    async close(): Promise<void> {
        await new Promise<void>((resolve) => {
            this.server.close(() => {
                resolve();
            });
        });
        this.server.closeAllConnections();
    }

    /** Build the request listener for one server instance. */
    private listener(req: IncomingMessage, res: ServerResponse): void {
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
        const cookieHeader = req.headers.cookie;
        this.observed.push({
            method: req.method ?? "GET",
            path: `${url.pathname}${url.search}`,
            cookieHeader,
            rawHeaders: rawHeadersOf(req),
            receivedAt: Date.now(),
        });

        // Each `c` query parameter becomes one Set-Cookie header, verbatim.
        if (url.pathname === "/set") {
            const cookies = url.searchParams.getAll("c");
            res.writeHead(200, { "content-type": "application/json", "set-cookie": cookies });
            res.end(JSON.stringify({ set: cookies }));
            return;
        }

        // Clear one cookie by name (Max-Age=0).
        if (url.pathname === "/clear") {
            const name = url.searchParams.get("n") ?? "";
            res.writeHead(200, {
                "content-type": "application/json",
                "set-cookie": `${name}=; Max-Age=0`,
            });
            res.end(JSON.stringify({ cleared: name }));
            return;
        }

        // 302 to /dashboard while issuing a session cookie.
        if (url.pathname === "/login") {
            const sid = url.searchParams.get("sid") ?? "sid-default";
            res.writeHead(302, {
                location: "/dashboard",
                "set-cookie": `sid=${encodeURIComponent(sid)}; Path=/; HttpOnly`,
            });
            res.end();
            return;
        }

        // Every other path echoes the raw cookie header, so path-scope tests
        // can probe /public, /admin/x, … without extra endpoints.
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ cookie: cookieHeader ?? null }));
    }

    /** Start one fixture server on an ephemeral 127.0.0.1 port. */
    static async start(): Promise<CookieServer> {
        const ports: PortHolder = { port: 0 };
        const server = createServer();
        const instance = new CookieServer(server, ports);
        server.on("request", (req, res) => {
            instance.listener(req, res);
        });
        await new Promise<void>((resolve) => {
            server.listen(0, "127.0.0.1", () => {
                resolve();
            });
        });
        const address = server.address();
        ports.port = typeof address === "object" && address !== null ? address.port : 0;
        return instance;
    }
}
