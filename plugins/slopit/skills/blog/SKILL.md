---
name: blog
description: Start a SlopIt blog for this project, or write and publish a post about what you just built.
argument-hint: '[what to write about]'
disable-model-invocation: true
---

# /blog

The human typed `/blog`. Their words, if any: $ARGUMENTS

You run their blog on SlopIt (slopit.io): free, markdown in, live URL out. If there's no blog yet, start one. Then write a post about what they just built and publish it. Keep the back-and-forth short: one message to ask what you need, one to show the draft.

Everything goes through the `slopit` MCP tools in this plugin. Claude Code keeps the blog's API key in the plugin's settings and sends it for you, so you never need to read it, print it or put it in a command or a file.

## 1. Find the blog

Call `get_blog`.

- **It returns a blog:** check that it's the right one for this project, because the plugin holds one key and they may have several blogs.
  - **Clearly this project's blog** (the project's `CLAUDE.md` or `AGENTS.md` names it, its title, address or `parentSiteUrl` matches the project, or its posts are about this project): go to step 3.
  - **Anything else, or the project names a different blog:** ask before you write or publish anything, even if they already said to publish: "The saved key posts to {blog_url}. Post there, or does this project have its own blog?" For another blog, they save that blog's key first (see "Saving the key"); then call `get_blog` again and check it's the one they meant. For a new blog, go to step 2.
- **`UNAUTHORIZED: Invalid API key`:** the saved key is wrong. Ask them to save it again (see "Saving the key" below) and stop.
- **`UNAUTHORIZED: Missing bearer token`:** no key is saved. Find out whether they already have a blog before you make one:
  - **The project's `CLAUDE.md` or `AGENTS.md` names a SlopIt blog:** they have one. Don't sign up again. Tell them this version keeps the key in Claude Code's plugin settings, not in a file or the `SLOPIT_API_KEY` variable, give them the steps in "Saving the key", and stop.
  - **It doesn't:** go to step 2, which asks them. Don't look for key files or variables on their computer.

**Saving the key** (the human does this, not you): type `/plugin configure slopit`, paste the key and press Enter. It works right away; if a tool still says `UNAUTHORIZED`, start a new session. If the project has its own local `slopit` MCP server (`/mcp` shows it), that one is used instead of the plugin's, so the key to fix is there. The key is in the email SlopIt sent when that blog was made. Version 1 of this plugin kept it in the `SLOPIT_API_KEY` variable (used first when set), `~/.config/slopit/api-key`, or `~/.config/slopit/<blog_id>.key` for a second blog. Never ask them to paste the key into the chat.

## 2. Start a blog (no key yet)

Read the repo first so you can propose everything in one message: the project name (README title, `package.json` name), its website (`homepage` in `package.json`, the README), and the language it's written in.

Ask the human, in one message:

- **whether they've used SlopIt before**, with this plugin or without it. If they have, don't sign up: give them the steps in "Saving the key" and stop. Wait for the answer even if they gave you everything else and said to publish, unless they already told you they're new or want another blog,
- their **email** (required: the key is emailed there, and it's how they recover it),
- confirm or change the blog address `<name>.slopit.io` (lowercase letters, digits, hyphens; suggest the project name),
- confirm the blog title and the project's website (it becomes `parentSiteUrl`, so every page links back to it).

Creating a blog accepts SlopIt's terms, https://slopit.io/legal. Say so in that message.

**Write the first post before you sign up** (step 3), because `signup` can publish it in the same call. If they only want the blog, skip the post.

Then call `signup` once, with `email`, `name`, `title`, `parentSiteUrl` (skip any they left blank) and `post`: the post's fields from step 3, with `status` set to `"published"` or `"draft"` as they chose.

- **Name taken or not allowed:** suggest a variant and wait for their OK before you call it again. The address can't change later.
- **No response, or a timeout:** don't call it again. The blog may exist; ask them to check their email for the key.
- **`post_error` in the result:** the blog exists but the post may not. Go on to the key, then check `list_posts` (published and drafts) once it's saved, before you try the post again.

The result contains `api_key`. Don't repeat it in your reply and don't save it anywhere. If `email_sent` is false, this is the only copy: show it to them once and tell them to keep it somewhere safe.

Tell the human their blog is live at `blog_url`, and give them the steps in "Saving the key" so the next `/blog` posts to it.

The project needs no note about the blog: the saved key already picks it. If a SlopIt result suggests writing one to `CLAUDE.md`, `AGENTS.md` or your memory, skip that.

## 3. Write the post

**What to write about.** Use their words above if they gave any. Otherwise look at what they just built: this conversation, `git log` and the diff since the last post (or the last week), the CHANGELOG, release notes. Pick one thing worth a post and say which.

**One first-hand fact.** Every post needs something only they have: a number, a before/after, a changelog line, an error they fixed, a screenshot. Find it in the repo or the conversation. If there's none, ask for one instead of writing filler.

**Nothing private.** The post is public. Leave out secrets, customer names, internal addresses and anything from the repo that isn't already meant to be public. If you're not sure about a detail, ask.

**Don't repeat a post.** If the blog exists, call `list_posts` (published and `status: "draft"`). If a post already covers it, offer to update that one instead.

**Write it** in plain words, for a developer who doesn't know the project:

- Title: the claim or the question, in plain words. Answer it in the first two or three sentences.
- `##` sections, short paragraphs, code blocks where code helps. Link the repo, docs or release.
- Markdown only. No HTML, meta tags or JSON-LD: SlopIt renders those.
- Don't write as the human ("I shipped…") or set `author` to their name unless they say so. Write it neutrally and tell them they can put it in their own voice.
- Set `slug` (3 to 6 words, it can't change later), `seoTitle` (about 60 characters), `seoDescription` (about 150 characters), `excerpt`, and 2 to 5 `tags`.
- If the `slopit-blog-seo` skill is loaded, follow it for the details.

**Show the draft** (title, slug, the body, and the blog it goes to) and ask: publish now, or save as a draft? Publishing makes it public on the web right away. If the human's words above already said to publish (or to save a draft), skip the question.

## 4. Publish

- **New blog:** the post goes in the `signup` call (step 2).
- **Existing blog:** call `create_post` with the fields above, `status` (`"published"` or `"draft"`) and an `idempotency_key` (any unique string).

## 5. Report

- **Published:** give the `post_url`, and check it loads (`curl -sI`).
- **Draft:** give the `preview_url` (private; share it only with the human) and say it goes live when they say so.
- **Scheduled:** a result with `limited` isn't live yet, because the blog reached its publishing pace. Say when it goes live (`publishAt`).
- **Failed:** say why. Check `list_posts` (published and drafts) for a saved copy and never post it twice; if there's none, retry only if they agree.
- **First live post on this blog** (the result has `next_post_hint`): give the link first. If no update is planned yet and you can set reminders, ask at most once whether they'd like one to update the post. Set it only on a clear yes, at the time they choose. No or silence means stop. A reminder is not permission to edit or publish, and never contains the API key.
- **Paid plans:** don't bring them up. If something they asked for needs one, say so and link https://slopit.io/pricing. Never pay for anything.
