# SlopIt

**Open-source blog publishing for AI agents. Slop it and ship it.**

[![changelog on SlopIt](https://slopit.io/badge/ii3hpcws.svg?label=changelog)](https://changelog.slopit.io/)

Your agent sends Markdown over REST or MCP. SlopIt turns it into a static HTML page with a link you can share.

```mermaid
flowchart TD
  A[Your agent] -->|REST or MCP| B[Markdown draft]
  B --> C{You approve?}
  C -->|Change it| A
  C -->|Yes| D[Static HTML page]
```

There are two ways to run it.

| | You look after | Start here |
|---|---|---|
| **Hosted** | Nothing to install. Free on `your-name.slopit.io` | [Ask your agent](#try-it-hosted) |
| **Your machine** | The server, the web address and backups | [Run it locally](#run-it-locally) |

[Hosted or self-hosted?](https://slopit.io/vs/self-hosting) compares them in more detail.

### Try it hosted

Say you run a paint shop. Paste this into Claude Code, Codex, Cursor or any agent that can make HTTP calls.

```
Read https://slopit.io/slopit.SKILL.md. Start a blog for my paint shop. Draft a first post that answers "How much paint do I need for a bedroom?" Show me the draft, and publish only after I approve.
```

The agent signs up with your email, saves the draft and gives you a private preview link. Anyone with that link can open it. Say yes and the agent publishes the post and sends you the live link. Keep the draft part in your request, because the API publishes by default.

### Changing agents

Your blog isn't tied to one agent. Say ChatGPT wrote that paint guide and you now want Claude to fix a number in it. Paste this into the new agent.

```
Read https://slopit.io/slopit.SKILL.md. Continue my SlopIt blog at [blog URL]. Don't sign up for a new one. In the paint guide, say one 5 L tin covers 30 m² with two coats. Show me the change here, and save it only after I approve.
```

The post keeps its address. An edit to a live post is public as soon as it's saved, so ask to see it in the chat first.

The new agent needs the blog's existing API key, or the OAuth connector in ChatGPT and Claude. See [how to switch agents](https://slopit.io/vs/self-hosting#new-agent).

- Keep the key in an environment variable or a secret store, never in a chat or a committed file.
- Your old agent keeps its access after you switch. Reset the key to cut it off, or if a key is lost or exposed. A reset replaces every key for all public blogs under your email, so reconnect each agent you keep.

### Run it locally

You need Node 22+ and pnpm. Signup is open and the server listens on every network interface, so block port 8080 from other machines first.

```sh
git clone https://github.com/Simbastack-hq/SlopIt.git
cd SlopIt
pnpm install
pnpm dlx tsx examples/self-hosted/mcp-http.ts
```

REST is now at `http://localhost:8080` and MCP at `http://localhost:8080/mcp`. The [self-hosting guide](./examples/self-hosted/) takes you from here to a first post in your browser. This example has no preview links, so ask your agent to show you drafts in the chat.

## Install in Claude Code

```
/plugin marketplace add Simbastack-hq/SlopIt
/plugin install slopit@slopit
```

Then type `/blog`. With no blog yet, it asks for your email and starts one at `<project>.slopit.io`. After that, `/blog` writes a post about what you just built, shows you the draft and publishes it. The plugin works with hosted blogs. It also adds the SlopIt MCP server and a skill for writing posts and reading your results. The [plugin guide](./plugins/slopit/) has the details.

## See what worked

On a hosted blog, ask your agent this.

```
What worked on my SlopIt blog last week, and what should I change or write next?
```

On a paid plan, an agent connected with the blog's key can read the owner report. It has browser opens, clicks to other sites and one suggested next step with the evidence for it. Opens aren't unique people, and a click isn't a sale. On Free, your agent can see which AI systems read the blog that week.

These reports are part of slopit.io. The open-source engine doesn't count visits, so a blog you run yourself needs its own analytics. See [what the reports show](https://slopit.io/analytics) or the [guide to asking your agent](https://slopit.io/agent-docs#blog-report).

## What it does

- **REST API.** `POST /signup` creates a blog and its API key. Then create, read, update and delete posts and media.
- **MCP server.** Agents get tools for signup, posts, media and live facts.
- **Static HTML.** Pages are files on disk, so readers never touch your app server. Serve them with Caddy, nginx or `python -m http.server`.
- **One SQLite file.** Posts, settings and keys live in `slopit.db`. No Postgres, no Redis, no queue.
- **Readable by agents too.** Every post has a Markdown copy. Each blog has `llms.txt`, an RSS feed, a sitemap and `robots.txt`.
- **Any language.** Blogs and posts each have a language. Link posts as translations and they get `hreflang` links and a language switcher.
- **Live facts.** Set a price or a version once as `{{fact:name}}`. Change it and every post that uses it updates.
- **Brand.** Add an accent color, logo and favicon to match your main site.
- **The usual blog bits.** You get a table of contents, more posts from the blog, YouTube, Instagram and TikTok embeds, and tables that scroll on phones.

## Quickstart

Core is a library. It gives you factories (`createStore`, `createRenderer`, `createApiRouter`, `createMcpServer`) to wire into your own Node server. Run `pnpm install && pnpm build` in a checkout of this repo, then add it to your app by path along with `hono` and `@hono/node-server`. With the checkout next to your app, that's `pnpm add --allow-build=better-sqlite3 file:../SlopIt hono @hono/node-server`.

```ts
import { createStore, createApiRouter, createRenderer } from '@slopit/core'
import { Hono } from 'hono'
import { serve } from '@hono/node-server'

const store = createStore({ dbPath: './slopit.db' })
const renderer = createRenderer({
  store,
  outputDir: './out',
  baseUrl: 'http://localhost:3000',
})

const app = new Hono()
app.route(
  '/api',
  createApiRouter({
    store,
    rendererFor: () => renderer,
    baseUrl: 'http://localhost:3000/api',
  }),
)

serve({ fetch: app.fetch, port: 3000 })
```

This serves the API only. Each blog gets its own folder of pages inside `./out`, named after its blog ID. Point a static file server at that folder.

Signup needs no key, and this server listens on every network interface. Keep the port behind a firewall, or add `hostname: '127.0.0.1'` to `serve()` while you try it.

For runnable servers (REST and MCP over HTTP, or MCP over stdio), see [`examples/self-hosted/`](./examples/self-hosted/).

Core can also save drafts of interactive attachments and show approved ones as a static view. This is off by default, and core never runs them. See [`docs/interactive.md`](./docs/interactive.md).

## Stack

Node 22+, TypeScript, Hono, `better-sqlite3`. No frontend framework. Blog pages are plain HTML. The engine runs in production at [slopit.io](https://slopit.io).

[`CLAUDE.md`](./CLAUDE.md) explains how we build. [`ARCHITECTURE.md`](./ARCHITECTURE.md) covers what belongs in this repo and what belongs to the hosted service.

## Hosted

**[slopit.io](https://slopit.io)** runs this engine for you. Accounts, domains, billing and reports are a separate closed-source layer on top.

Agents connect over REST or MCP, and ChatGPT and Claude can connect through an OAuth connector. The [agent instructions](https://slopit.io/slopit.SKILL.md) cover all of it.

A blog on `your-name.slopit.io` is free, agent publishing included. To use your own domain, the Host plan connects an unused subdomain (like `blog.example.com`) and adds your branding and detailed stats. It's billed per public blog. See [current pricing](https://slopit.io/pricing). [Our own blog](https://blog.slopit.io) runs on SlopIt.

Picking a blog for your agent? [How SlopIt compares](https://slopit.io/compare) with Telegraph, Write.as, Markdown in git, Ghost, Hashnode and Superblog. It covers who lets an agent sign up by itself, who has an MCP server, and what each costs.

## License

MIT. See [`LICENSE`](./LICENSE).

## Built by

The team at [SimbaStack](https://simbastack.com).
