/**
 * In-memory stand-in for the GitHub REST endpoints the exporter calls, with
 * git tree semantics: a tree posted without `base_tree` holds only its own
 * entries, one posted with it starts from the base and adds to it.
 */
export class InMemoryGitForge {
  private readonly trees = new Map<string, Map<string, string>>();
  private readonly commits = new Map<
    string,
    { tree: string; parents: string[] }
  >();
  private readonly blobs = new Map<string, string>();
  private counter = 0;
  private exists = false;
  readonly branches = new Map<string, string>();

  /** Create the repository up front with these files on `main`. */
  seed(files: Record<string, string>): string {
    this.exists = true;
    const tree = this.putTree(new Map(Object.entries(files)));
    const commit = this.putCommit(tree, []);
    this.branches.set("main", commit);
    return commit;
  }

  filesOn(branch: string): Record<string, string> {
    const commit = this.commits.get(this.branches.get(branch) ?? "");
    return Object.fromEntries(this.trees.get(commit?.tree ?? "") ?? []);
  }

  readonly fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = url.replace("https://api.github.com", "");
    const body = init?.body ? JSON.parse(init.body as string) : {};
    const reply = (status: number, json: unknown) =>
      ({
        ok: status < 300,
        status,
        headers: new Headers(),
        json: async () => json,
      }) as Response;

    if (path === "/user") return reply(200, { login: "octocat" });
    if (path === "/user/repos") {
      if (this.exists) {
        return reply(422, { errors: [{ message: "name already exists" }] });
      }
      this.seed({ "README.md": "auto" });
      return reply(201, { default_branch: "main" });
    }
    const rest = path.replace(/^\/repos\/[^/]+\/[^/]+/, "");
    if (rest === "") {
      return this.exists
        ? reply(200, { default_branch: "main" })
        : reply(404, { message: "Not Found" });
    }
    if (rest === "/git/blobs") {
      const sha = this.nextSha("blob");
      this.blobs.set(sha, Buffer.from(body.content, "base64").toString());
      return reply(201, { sha });
    }
    if (rest === "/git/trees") {
      const files = new Map(this.trees.get(body.base_tree) ?? []);
      for (const entry of body.tree) {
        files.set(entry.path, this.blobs.get(entry.sha) ?? "");
      }
      return reply(201, { sha: this.putTree(files) });
    }
    if (rest === "/git/commits") {
      return reply(201, {
        sha: this.putCommit(body.tree, body.parents ?? []),
      });
    }
    if (rest.startsWith("/git/commits/")) {
      const commit = this.commits.get(rest.slice("/git/commits/".length));
      return reply(200, { tree: { sha: commit?.tree } });
    }
    if (rest.startsWith("/git/ref/heads/")) {
      const sha = this.branches.get(rest.slice("/git/ref/heads/".length));
      return sha ? reply(200, { object: { sha } }) : reply(404, {});
    }
    if (method === "POST" && rest === "/git/refs") {
      const name = String(body.ref).slice("refs/heads/".length);
      if (this.branches.has(name)) {
        return reply(422, { message: "Reference already exists" });
      }
      this.branches.set(name, body.sha);
      return reply(201, {});
    }
    if (method === "PATCH" && rest.startsWith("/git/refs/heads/")) {
      this.branches.set(rest.slice("/git/refs/heads/".length), body.sha);
      return reply(200, {});
    }
    return reply(404, { message: "Not Found" });
  }) as typeof fetch;

  private nextSha(kind: string): string {
    this.counter += 1;
    return `${kind}${this.counter}`;
  }

  private putTree(files: Map<string, string>): string {
    const sha = this.nextSha("tree");
    this.trees.set(sha, files);
    return sha;
  }

  private putCommit(tree: string, parents: string[]): string {
    const sha = this.nextSha("commit");
    this.commits.set(sha, { tree, parents });
    return sha;
  }
}
