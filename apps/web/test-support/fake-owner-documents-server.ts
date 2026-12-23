interface Doc {
  payload: unknown;
  rev: number;
  projectId: string;
}

/**
 * Answers as the owner-documents routes do, for one kind: revisions as ETags,
 * If-Match and If-None-Match, 404, 409, 412 and the list of a project.
 */
export class FakeOwnerDocumentsServer {
  docs = new Map<string, Doc>();
  calls: { method: string; path: string; headers: Headers }[] = [];
  /** Runs before a request is answered; may return the answer itself. */
  before: (method: string, path: string) => Response | void | Promise<void> =
    () => {};
  private rev = 0;

  constructor(private readonly kind: string) {}

  put(user: string, id: string, payload: unknown, projectId: string): number {
    this.rev += 1;
    this.docs.set(`${user}/${id}`, { payload, rev: this.rev, projectId });
    return this.rev;
  }
  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length;
  }

  fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = new URL(String(input), "http://app.test");
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    this.calls.push({ method, path: url.pathname + url.search, headers });
    const early = await this.before(method, url.pathname);
    if (early) return early;
    const match =
      /^\/api\/tenants\/([^/]+)\/documents(?:\/([^/]+)\/([^/]+))?$/.exec(
        url.pathname,
      );
    if (!match || (match[2] ?? this.kind) !== this.kind)
      return new Response(null, { status: 500 });
    const user = decodeURIComponent(match[1] ?? "");
    if (match[3] === undefined) {
      const documents = [...this.docs]
        .filter(
          ([key, doc]) =>
            key.startsWith(`${user}/`) &&
            doc.projectId === url.searchParams.get("projectId") &&
            url.searchParams.get("kind") === this.kind,
        )
        .map(([key, doc]) => ({
          kind: this.kind,
          id: key.slice(user.length + 1),
          projectId: doc.projectId,
          rev: doc.rev,
          updatedAt: 1,
        }));
      return Response.json({ documents });
    }
    const id = decodeURIComponent(match[3]);
    const doc = this.docs.get(`${user}/${id}`);
    const tag = (rev: number) => ({ ETag: `"rev:${rev}"` });
    const ifMatch = /^"rev:(\d+)"$/.exec(headers.get("If-Match") ?? "")?.[1];
    if (method === "GET") {
      return doc
        ? Response.json(
            { payload: doc.payload, updatedAt: 1 },
            { headers: tag(doc.rev) },
          )
        : new Response(null, { status: 404 });
    }
    if (ifMatch !== undefined && !doc)
      return new Response(null, { status: 404 });
    if (method === "DELETE") {
      if (doc && Number(ifMatch) !== doc.rev) {
        return new Response(null, { status: 412, headers: tag(doc.rev) });
      }
      this.docs.delete(`${user}/${id}`);
      return new Response(null, { status: 204 });
    }
    if (doc && headers.get("If-None-Match") === "*") {
      return new Response(null, { status: 412, headers: tag(doc.rev) });
    }
    if (doc && Number(ifMatch) !== doc.rev) {
      return new Response(null, { status: 409, headers: tag(doc.rev) });
    }
    const body = JSON.parse(String(init?.body)) as {
      payload: unknown;
      projectId: string;
    };
    const rev = this.put(user, id, body.payload, body.projectId);
    return Response.json({}, { headers: tag(rev) });
  };
}
