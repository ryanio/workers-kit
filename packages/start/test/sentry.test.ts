import {
  Client,
  type ClientOptions,
  createTransport,
  type ErrorEvent,
  type Options,
  resolvedSyncPromise,
  setCurrentClient,
  startSpan,
} from "@sentry/core";
import { describe, expect, it } from "vitest";
import {
  browserSentryOptions,
  isBrowserNoise,
  isLocalEvent,
  LOCAL_URL,
  redactUrls,
  SENTRY_DATA_COLLECTION,
  sentryConnectSource,
  sentryReportUri,
  validDsn,
  workerSentryOptions,
} from "../src/sentry.js";

const DSN = "https://key@o1.ingest.sentry.io/2";
const at = (url: string): ErrorEvent => ({ type: undefined, request: { url } });
const error = (value: string): ErrorEvent => ({
  type: undefined,
  exception: { values: [{ value }] },
});

describe("isLocalEvent", () => {
  it("knows local servers and keeps events without a request", () => {
    for (const url of [
      "http://localhost:5173/x",
      "http://127.0.0.1:8787/",
      "http://[::1]/",
      "http://app.localhost/",
    ]) {
      expect(isLocalEvent(at(url)), url).toBe(true);
    }
    expect(isLocalEvent(at("https://example.com/"))).toBe(false);
    expect(isLocalEvent({})).toBe(false);
    expect(isLocalEvent(at("not a url"))).toBe(false);
  });
});

describe("workerSentryOptions", () => {
  it("is off without a usable DSN", () => {
    for (const SENTRY_DSN of [undefined, "", "off", "http://insecure"]) {
      expect(workerSentryOptions({ SENTRY_DSN })).toMatchObject({
        dsn: undefined,
        enabled: false,
      });
    }
  });

  it("drops local events only, then runs the app's own beforeSend", () => {
    const seen: unknown[] = [];
    const options = workerSentryOptions(
      { SENTRY_DSN: ` ${DSN} ` },
      {
        tags: { runtime: "worker" },
        beforeSend: (event) => {
          seen.push(event);
          return { ...event, tags: { scrubbed: "yes" } };
        },
      },
    );
    expect(options).toMatchObject({
      dsn: DSN,
      enabled: true,
      initialScope: { tags: { runtime: "worker" } },
    });
    expect(options).not.toHaveProperty("tracesSampleRate");
    expect(options).not.toHaveProperty("release");
    expect(options).not.toHaveProperty("environment");
    expect(options.beforeSend(at("http://localhost/"), {})).toBeNull();
    expect(seen).toHaveLength(0);
    const kept = options.beforeSend(
      { ...at("https://example.com/"), ...error("Failed to fetch") },
      {},
    );
    expect(kept).toMatchObject({ tags: { scrubbed: "yes" } });
    expect(options).not.toHaveProperty("beforeSendTransaction");
  });

  it("drops a Workflow engine abort and keeps errors that only mention one", () => {
    const { beforeSend } = workerSentryOptions({ SENTRY_DSN: DSN });
    for (const value of [
      "Aborting engine: Grace period complete",
      "Aborting engine: new version deployed",
    ]) {
      expect(beforeSend(error(value), {}), value).toBeNull();
    }
    for (const value of [
      "send-email failed after Aborting engine: Grace period complete",
      "Aborting engineering review",
    ]) {
      expect(beforeSend(error(value), {}), value).not.toBeNull();
    }
  });

  it("awaits an async beforeSend, as Sentry does", async () => {
    const options = workerSentryOptions(
      { SENTRY_DSN: DSN },
      {
        beforeSend: async (event) =>
          event.message === "drop" ? null : { ...event, tags: { late: "1" } },
      },
    );
    expect(options.beforeSend(at("http://localhost/"), {})).toBeNull();
    await expect(
      options.beforeSend({ ...at("https://example.com/"), message: "x" }, {}),
    ).resolves.toMatchObject({ tags: { late: "1" } });
    await expect(
      options.beforeSend(
        { ...at("https://example.com/"), message: "drop" },
        {},
      ),
    ).resolves.toBeNull();
  });

  it("collects no user info, cookies, bodies, query data or AI content by default", () => {
    const options = workerSentryOptions({ SENTRY_DSN: DSN });
    expect(options.dataCollection).toEqual(SENTRY_DATA_COLLECTION);
    expect(options.dataCollection).toMatchObject({
      userInfo: false,
      cookies: false,
      httpBodies: [],
      databaseQueryData: false,
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
      stackFrameVariables: false,
    });
    expect(options.dataCollection.urlQueryParams).toHaveProperty("deny");
    expect(options.dataCollection.httpHeaders).toMatchObject({
      request: { deny: expect.arrayContaining(["forwarded"]) },
    });
  });

  it("applies a dataCollection override field by field over the strict default", () => {
    const options = workerSentryOptions(
      { SENTRY_DSN: DSN },
      { dataCollection: { httpBodies: ["incomingRequest"], userInfo: true } },
    );
    expect(options.dataCollection).toMatchObject({
      httpBodies: ["incomingRequest"],
      userInfo: true,
      cookies: false,
      databaseQueryData: false,
    });
    const browser = browserSentryOptions({
      dsn: DSN,
      dataCollection: { cookies: { allow: ["theme"] } },
    });
    expect(browser.dataCollection).toMatchObject({
      cookies: { allow: ["theme"] },
      userInfo: false,
    });
  });

  it("type-checks as Sentry 11 options", () => {
    const worker: Options = workerSentryOptions({ SENTRY_DSN: DSN });
    const browser: Options = browserSentryOptions({ dsn: DSN });
    expect(worker.dataCollection).toEqual(browser.dataCollection);
  });
});

describe("browserSentryOptions", () => {
  it("drops browser noise, local pages and extension scripts", () => {
    const options = browserSentryOptions({
      dsn: DSN,
      noise: [/ResizeObserver/],
    });
    expect(options.enabled).toBe(true);
    for (const message of [
      "TypeError: Failed to fetch",
      "Load failed",
      "NetworkError when attempting to fetch resource.",
      "Object captured as promise rejection with keys: code, message",
      "User rejected the request.",
      "ResizeObserver loop limit exceeded",
    ]) {
      expect(options.beforeSend(error(message), {}), message).toBeNull();
    }
    expect(
      options.beforeSend(error("Cannot read properties of undefined"), {}),
    ).not.toBeNull();
    expect(options.beforeSend(at("http://localhost:3000/"), {})).toBeNull();
    expect(
      options.denyUrls.some((re) =>
        re.test("chrome-extension://abc/inpage.js"),
      ),
    ).toBe(true);
    expect(
      options.denyUrls.some((re) => re.test("webkit-masked-url://hidden/")),
    ).toBe(true);
  });

  it("stays off for a dev build even with a DSN", () => {
    expect(browserSentryOptions({ dsn: DSN, enabled: false }).enabled).toBe(
      false,
    );
    expect(browserSentryOptions({}).enabled).toBe(false);
  });

  it("reads message and logentry too, and keeps what the app asks it to", () => {
    const options = browserSentryOptions({
      dsn: DSN,
      keep: (event) => event.extra?.step === "connect",
    });
    expect(
      options.beforeSend({ type: undefined, message: "Network Error" }, {}),
    ).toBeNull();
    expect(
      options.beforeSend(
        { type: undefined, logentry: { message: "Load failed" } },
        {},
      ),
    ).toBeNull();
    expect(
      options.beforeSend(
        error("Object captured as promise rejection with keys: message, code"),
        {},
      ),
    ).toBeNull();
    const kept = { ...error("Failed to fetch"), extra: { step: "connect" } };
    expect(options.beforeSend(kept, {})).toBe(kept);
    expect(
      options.beforeSend(
        { ...at("http://localhost/"), extra: { step: "connect" } },
        {},
      ),
    ).toBeNull();
  });

  it("exposes the noise check on its own", () => {
    expect(isBrowserNoise(error("load failed"))).toBe(true);
    expect(isBrowserNoise(error("real bug"))).toBe(false);
    expect(validDsn("off")).toBeUndefined();
  });
});

/** A bare Sentry 11 client with streamed spans, the default lifecycle in its SDKs. */
class TestClient extends Client {
  /** Public, where Client keeps its constructor protected. */
  constructor(options: ClientOptions) {
    super(options);
  }
  eventFromException() {
    return resolvedSyncPromise({});
  }
  eventFromMessage() {
    return resolvedSyncPromise({});
  }
}

function useClient(options: object) {
  const client = new TestClient({
    dsn: DSN,
    integrations: [],
    stackParser: () => [],
    transport: () =>
      createTransport({ recordDroppedEvent: () => {} }, () =>
        resolvedSyncPromise({}),
      ),
    tracesSampleRate: 1,
    traceLifecycle: "stream",
    ...options,
  });
  setCurrentClient(client);
  client.init();
}

/** Whether the SDK records a request span for `url` and a child under it, as it would send them. */
function recorded(url: string, op = "http.server"): [boolean, boolean] {
  return startSpan(
    { name: "GET", attributes: { "sentry.op": op, "url.full": url } },
    (root) => [
      root.isRecording(),
      startSpan({ name: "db.query" }, (child) => child.isRecording()),
    ],
  );
}

describe("ignoreSpans under Sentry 11", () => {
  it("drops a Worker request span from a local server, with its children", () => {
    useClient(workerSentryOptions({ SENTRY_DSN: DSN }));
    for (const url of [
      "http://localhost:8787/api",
      "http://127.0.0.1:5173/",
      "http://[::1]/",
      "http://app.localhost/x?y=1",
    ]) {
      expect(recorded(url), url).toEqual([false, false]);
    }
  });

  it("keeps a production request span", () => {
    useClient(workerSentryOptions({ SENTRY_DSN: DSN }));
    for (const url of [
      "https://example.com/api",
      "https://localhost.example.com/",
      "https://example.com/?next=http://localhost/",
    ]) {
      expect(recorded(url), url).toEqual([true, true]);
    }
  });

  it("drops a local pageload in the browser and keeps a production one", () => {
    useClient(browserSentryOptions({ dsn: DSN, ignoreSpans: [/^health$/] }));
    expect(recorded("http://localhost:3000/", "pageload")).toEqual([
      false,
      false,
    ]);
    expect(recorded("https://example.com/", "pageload")).toEqual([true, true]);
    expect(startSpan({ name: "health" }, (s) => s.isRecording())).toBe(false);
  });

  it("matches the same URLs as isLocalEvent", () => {
    for (const url of [
      "http://localhost:5173/x",
      "http://127.0.0.1:8787/",
      "http://[::1]/",
      "http://app.localhost/",
      "https://example.com/",
      "https://localhost.example.com/",
      "http://user@localhost/",
      "https://example.com/localhost",
    ]) {
      expect(LOCAL_URL.test(url), url).toBe(isLocalEvent(at(url)));
    }
  });
});

describe("sentryReportUri and sentryConnectSource", () => {
  it("is undefined, not a throw, for a DSN whose key is not valid percent-encoding", () => {
    const bad = "https://%E0%A4%A@o1.ingest.sentry.io/1";
    expect(sentryReportUri(bad)).toBeUndefined();
    expect(sentryConnectSource(bad)).toBeUndefined();
  });

  it("builds the security endpoint and origin for US, EU and self-hosted DSNs", () => {
    const us = "https://abc123@o42.ingest.us.sentry.io/4507";
    expect(sentryReportUri(us)).toBe(
      "https://o42.ingest.us.sentry.io/api/4507/security/?sentry_key=abc123",
    );
    expect(sentryConnectSource(us)).toBe("https://o42.ingest.us.sentry.io");

    const eu = "https://def456@o7.ingest.de.sentry.io/99";
    expect(sentryReportUri(eu)).toBe(
      "https://o7.ingest.de.sentry.io/api/99/security/?sentry_key=def456",
    );
    expect(sentryConnectSource(eu)).toBe("https://o7.ingest.de.sentry.io");

    const self = "https://k@sentry.example.com:8443/sentry/3";
    expect(sentryReportUri(self)).toBe(
      "https://sentry.example.com:8443/sentry/api/3/security/?sentry_key=k",
    );
    expect(sentryConnectSource(self)).toBe("https://sentry.example.com:8443");
  });

  it("returns undefined for a DSN that is not one", () => {
    for (const dsn of [
      undefined,
      "",
      "off",
      "http://k@o1.ingest.sentry.io/2",
      "https://o1.ingest.sentry.io/2",
      "https://k@o1.ingest.sentry.io/",
      "https://k@o1.ingest.sentry.io/project",
    ]) {
      expect(sentryReportUri(dsn)).toBeUndefined();
      expect(sentryConnectSource(dsn)).toBeUndefined();
    }
  });
});

/** Fake keys in the shapes providers issue: mixed case, with `-` and `_`, no digit, hex, lower case. */
const FAKE_KEYS = [
  "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY",
  "Zq8_xT-4mWc2RvK7nLpY0sHd9GfJ3bQe",
  "qWzRtXvBnMkLpHgFdSaQeYuIoPzXcVbN",
  "0123456789abcdef0123456789abcdef",
  "k3j9x7q2w5m8z1p4r6t0y3n5",
];
const [KEY = ""] = FAKE_KEYS;

describe("redactUrls", () => {
  it("removes a key from a versioned path and keeps the host and the rest", () => {
    for (const key of FAKE_KEYS) {
      expect(redactUrls(`https://eth.rpc.example/v2/${key}`), key).toBe(
        "https://eth.rpc.example/v2/[redacted]",
      );
      expect(
        redactUrls(`POST https://rpc.example/nft/v3/${key}/getNFTs?owner=0x1.`),
      ).toBe("POST https://rpc.example/nft/v3/[redacted]/getNFTs?owner=0x1.");
    }
  });

  it("removes secrets from queries, fragments, other paths and user info", () => {
    for (const [url, cleaned] of [
      [
        `https://a.example/x?chain=1&api_key=${KEY}&page=2`,
        "https://a.example/x?chain=1&api_key=[redacted]&page=2",
      ],
      [
        `https://a.example/x?apikey=${KEY}`,
        "https://a.example/x?apikey=[redacted]",
      ],
      [`https://a.example/x?key=${KEY}`, "https://a.example/x?key=[redacted]"],
      [
        `https://a.example/cb#access_token=${KEY}&state=1`,
        "https://a.example/cb#access_token=[redacted]&state=1",
      ],
      [
        `https://a.example/api/webhooks/123456/${KEY}`,
        "https://a.example/api/webhooks/123456/[redacted]",
      ],
      [
        "https://api.telegram.org/bot123456:short-token/getMe",
        "https://api.telegram.org/bot123456:[redacted]/getMe",
      ],
      [
        `https://a.example/?rpc=https%3A%2F%2Frpc.example%2Fv2%2F${KEY}`,
        "https://a.example/?rpc=https%3A%2F%2Frpc.example%2Fv2%2F[redacted]",
      ],
      [
        `https://a.example/go?to=https://b.example/x?key=${KEY}`,
        "https://a.example/go?to=https://b.example/x?key=[redacted]",
      ],
      [
        "postgres://app:hunter2@db.example:5432/main",
        "postgres://[redacted]@db.example:5432/main",
      ],
    ] as const) {
      expect(redactUrls(url), url).toBe(cleaned);
    }
  });

  it("leaves ordinary URLs and text as they were", () => {
    for (const text of [
      "https://example.com/",
      "https://example.com/bot/888/generate?tab=art&page=2#details",
      "https://example.com/blog/how-we-built-the-museum-crossover-in-2026",
      "https://api.example/v1/get-token-balances-for-owner",
      "https://api.example/v1/getErc20TokenBalancesForOwner",
      "https://api.example/v2/collection/glyphbots/nfts?limit=50&next=2",
      "https://api.example/v1/0x00a839de7922491683f547a67795204763ff8237",
      "https://api.example/v1/123e4567-e89b-42d3-a456-426614174000",
      "https://example.com/tx/0x9fc76417374aa880d4449a1f7f31ec597f00b1f6f3dd2d66f4c9c6c445836d8b",
      "https://example.com/commit/0123456789abcdef0123456789abcdef01234567",
      "https://ipfs.example/ipfs/QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWWU7bX/1.png",
      "https://example.com/assets/index-Dk3jF9aB.js",
      "https://example.com/x?token=[Filtered]&tokenId=42",
      `no url here, only ${KEY}`,
    ]) {
      expect(redactUrls(text), text).toBe(text);
    }
  });
});

describe("secrets in URLs under workerSentryOptions", () => {
  const url = `https://rpc.example/v2/${KEY}`;
  const clean = "https://rpc.example/v2/[redacted]";

  it("removes them from every part of an event, and what the app's beforeSend adds", () => {
    const { beforeSend } = workerSentryOptions(
      { SENTRY_DSN: DSN },
      { beforeSend: (event) => ({ ...event, tags: { upstream: url } }) },
    );
    const crumb = {
      type: "http",
      category: "fetch",
      data: { method: "POST", url, status_code: 429 },
    };
    const sent = beforeSend(
      {
        type: undefined,
        message: `call to ${url} failed`,
        logentry: { message: url, params: [url] },
        exception: { values: [{ type: "Error", value: `429 from ${url}` }] },
        breadcrumbs: [crumb, { message: "clicked" }],
        request: {
          url: `https://example.com/go?key=${KEY}`,
          query_string: `key=${KEY}&page=2`,
          headers: { referer: url },
        },
        extra: { nested: { list: [url] }, count: 3 },
      },
      {},
    );
    expect(sent).toEqual({
      type: undefined,
      message: `call to ${clean} failed`,
      logentry: { message: clean, params: [clean] },
      exception: { values: [{ type: "Error", value: `429 from ${clean}` }] },
      breadcrumbs: [
        { ...crumb, data: { ...crumb.data, url: clean } },
        { message: "clicked" },
      ],
      request: {
        url: "https://example.com/go?key=[redacted]",
        query_string: "key=[redacted]&page=2",
        headers: { referer: clean },
      },
      extra: { nested: { list: [clean] }, count: 3 },
      tags: { upstream: clean },
    });
    // The breadcrumb is still held by the scope, for the next event.
    expect(crumb.data.url).toBe(url);
  });

  it("removes them from a span's name and attributes, after the app's own hook", () => {
    const span = {
      trace_id: "0123456789abcdef0123456789abcdef",
      span_id: "0123456789abcdef",
      name: `POST ${url}`,
      start_timestamp: 1,
      status: "ok" as const,
      is_segment: false,
      attributes: {
        "url.full": `${url}?key=${KEY}&page=2`,
        "url.path": `/v2/${KEY}`,
        "url.query": `key=${KEY}&page=2`,
        "url.domain": "rpc.example",
        "http.response.status_code": 200,
      },
    };
    const expected = {
      ...span,
      name: `POST ${clean}`,
      attributes: {
        "url.full": `${clean}?key=[redacted]&page=2`,
        "url.path": "/v2/[redacted]",
        "url.query": "key=[redacted]&page=2",
        "url.domain": "rpc.example",
        "http.response.status_code": 200,
      },
    };
    expect(
      workerSentryOptions({ SENTRY_DSN: DSN }).beforeSendSpan(span),
    ).toEqual(expected);
    const { beforeSendSpan } = workerSentryOptions(
      { SENTRY_DSN: DSN },
      {
        beforeSendSpan: (s) => ({
          ...s,
          attributes: { ...s.attributes, "app.upstream": url },
        }),
      },
    );
    expect(beforeSendSpan(span)).toEqual({
      ...expected,
      attributes: { ...expected.attributes, "app.upstream": clean },
    });
  });
});
