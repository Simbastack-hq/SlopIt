# Self-Hosted SlopIt

Run `@slopit/core` on your own machine with one Node process, one SQLite file and static pages on disk. If you'd rather not run a server, [Hosted or self-hosted?](https://slopit.io/vs/self-hosting) compares this with slopit.io.

There are two runnable examples:

- [`mcp-http.ts`](./mcp-http.ts) serves REST and MCP (`/mcp`) over HTTP, with API keys.
- [`mcp-stdio.ts`](./mcp-stdio.ts) serves MCP over stdio to one local agent, without API keys.

You bring the process manager, static file server and TLS. This repo has no Dockerfile, Compose file or Caddyfile.

## Before you start

`mcp-http.ts` has open signup. Anyone who can reach its port can create a blog and get an API key for it, over REST or MCP. The server listens on every network interface, so other machines on your network may reach it.

Block port 8080 from other machines with your firewall before you run it. If you put it online later, restrict signup and `/mcp` at your proxy.

## Run it

You need Node 22+, pnpm, curl and Python 3. The steps use a bash or zsh shell.

**1. Start the server** from the repo root.

```sh
pnpm install
pnpm dlx tsx examples/self-hosted/mcp-http.ts
```

It prints nothing when it starts. Leave it running.

**2. Create a blog** from a second terminal, also in the repo root. This keeps the blog ID and API key in shell variables for the next steps.

```sh
SIGNUP=$(curl -fsS -X POST http://localhost:8080/signup \
  -H 'Content-Type: application/json' \
  -d '{"name":"demo","title":"Demo"}')
BLOG_ID=$(printf '%s' "$SIGNUP" | node -p 'JSON.parse(fs.readFileSync(0)).blog_id')
API_KEY=$(printf '%s' "$SIGNUP" | node -p 'JSON.parse(fs.readFileSync(0)).api_key')
echo "$BLOG_ID"
```

Blog names are unique, so change `demo` if you run this twice.

**3. Publish a post.**

```sh
curl -fsS -X POST "http://localhost:8080/blogs/$BLOG_ID/posts" \
  -H "Authorization: Bearer $API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"title":"Hello","body":"First post."}'
```

**4. Look at it.** The Node process only writes the pages, so serve them with Python. This server is reachable from your machine only.

```sh
python3 -m http.server 8081 --bind 127.0.0.1 --directory "out/$BLOG_ID"
```

Open `http://127.0.0.1:8081/hello/`. The `post_url` from step 3 starts with `SLOPIT_BASE_URL`, so it only opens once a web server serves the pages there.

To keep the blog, save the API key somewhere safe. `echo "$API_KEY"` shows it.

## Settings

| Variable | Default | What it sets |
|---|---|---|
| `SLOPIT_DB` | `./slopit.db` | SQLite file |
| `SLOPIT_OUT` | `./out` | Where pages are written |
| `SLOPIT_BASE_URL` | `http://localhost:8080` | Public URL of the blog. `mcp-http.ts` also uses it for the API and MCP links |
| `PORT` | `8080` | Port for `mcp-http.ts` |

## Reverse-proxy MIME types

The renderer emits four agent-facing files alongside `<slug>/index.html`: `<slug>.md`, `llms.txt`, `feed.xml`, `sitemap.xml`. (It also writes `robots.txt`, which every server already sends as `text/plain`.) Browsers and HTTP clients only render these correctly if the reverse proxy advertises the right `Content-Type` header. Your Caddy, nginx, Traefik or Apache config should set:

| Path | Content-Type |
|---|---|
| `*.md` | `text/markdown; charset=utf-8` |
| `/llms.txt` | `text/markdown; charset=utf-8` |
| `/feed.xml` | `application/rss+xml; charset=utf-8` |
| `/sitemap.xml` | `application/xml; charset=utf-8` |

Caddy syntax for reference:

```caddy
@markdown path *.md
header @markdown Content-Type "text/markdown; charset=utf-8"

@llmstxt path /llms.txt
header @llmstxt Content-Type "text/markdown; charset=utf-8"

@feed path /feed.xml
header @feed Content-Type "application/rss+xml; charset=utf-8"

@sitemap path /sitemap.xml
header @sitemap Content-Type "application/xml; charset=utf-8"
```

Without these rules the files still serve, but browsers may render `.md` as `text/plain` (no styling) and feed readers may reject `feed.xml` as `text/xml` instead of RSS.

## Philosophy

The self-hosted examples are a contract. Every core change must keep them running and a post publishable via `POST /blogs/:id/posts`. If it doesn't, the change doesn't merge.
