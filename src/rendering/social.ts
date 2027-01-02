import type { ThemeStrings } from './strings.js'
import { escapeHtml } from './templates.js'

// Instagram and TikTok posts. A paragraph holding nothing but a post's URL
// becomes a small card: a link to the original, and a button that loads the
// post in place. Nothing contacts either site until the reader presses it.
// Why not a lazy iframe or the sites' own embed code:
// docs/solutions/social-embeds.md

// Matched against the text as written, not a parsed URL, so a port, a login
// or an encoded path can't slip through. Query and fragment are dropped.
// `/reels/CODE/` is another address of `/reel/CODE/`, and becomes it, so hosts
// have one Reel path to allow.
const INSTAGRAM =
  /^https:\/\/(?:www\.)?instagram\.com\/(p|reels?)\/([A-Za-z0-9_-]{1,64})\/?(?:[?#]\S*)?$/
const TIKTOK =
  /^https:\/\/(?:www\.)?tiktok\.com\/(@[A-Za-z0-9_.]{2,24}\/(?:video|photo)\/(\d{15,20}))\/?(?:[?#]\S*)?$/

/**
 * The card for a bare Instagram or TikTok post URL, or null when `text` is
 * anything else. Every address is rebuilt from the matched parts, whose
 * characters need no escaping.
 *
 * @internal
 */
export function renderSocialPost(text: string): string | null {
  const instagram = INSTAGRAM.exec(text)
  if (instagram) {
    const post = `instagram.com/${instagram[1] === 'p' ? 'p' : 'reel'}/${instagram[2]}/`
    return card('Instagram', post, `https://www.${post}embed/`)
  }
  const tiktok = TIKTOK.exec(text)
  if (tiktok) {
    const player = `https://www.tiktok.com/player/v1/${tiktok[2]}?autoplay=0`
    return card('TikTok', `tiktok.com/${tiktok[1]}`, player)
  }
  return null
}

function card(site: string, post: string, embed: string): string {
  return `<p class="social-post" data-site="${site}" data-embed="${embed}"><a href="https://www.${post}" rel="noreferrer" dir="ltr">${post}</a></p>\n`
}

/**
 * The script that gives each card its button and shortens its link from the
 * address to "Open original", or '' for a body without a card. Only post
 * pages get it: anywhere else, and without JavaScript, a card is just its
 * link. The button loads the post under the two controls, then hides it;
 * hiding removes the iframe, so playback stops and another press retries.
 * The link's accessible name adds the site, which "Hide post" doesn't say.
 *
 * @internal
 */
export function renderSocialScript(
  bodyHtml: string,
  strings: Pick<ThemeStrings, 'loadPost' | 'hidePost' | 'openOriginal'>,
): string {
  // Author HTML is stripped or escaped, so this tag is always ours.
  if (!bodyHtml.includes('<p class="social-post"')) return ''
  // \ufe0e keeps the arrow a text character; some phones draw it as an emoji.
  // The button keeps its width under the shorter label, so the link beside
  // it doesn't move.
  return `<script data-load="${escapeHtml(strings.loadPost)}" data-hide="${escapeHtml(strings.hidePost)}" data-open="${escapeHtml(strings.openOriginal)}">
{
  const { load, hide, open } = document.currentScript.dataset
  const arrow = document.dir === 'rtl' ? '\\u2196\\ufe0e' : '\\u2197\\ufe0e'
  for (const post of document.querySelectorAll('.social-post')) {
    const { site, embed } = post.dataset
    const link = post.querySelector('a')
    link.removeAttribute('dir')
    link.textContent = open + '\\u00a0' + arrow
    link.setAttribute('aria-label', open + ' (' + site + ')')
    const button = document.createElement('button')
    button.type = 'button'
    let frame = null
    const label = () => {
      button.textContent = frame ? hide : load.replace('{site}', site)
      button.setAttribute('aria-expanded', String(frame !== null))
    }
    button.addEventListener('click', () => {
      if (frame) {
        frame.remove()
        frame = null
      } else {
        button.style.minWidth = 'min(' + button.offsetWidth + 'px, 100%)'
        frame = document.createElement('iframe')
        frame.title = site
        frame.allow = 'fullscreen'
        frame.referrerPolicy = 'no-referrer'
        frame.src = embed
        post.append(frame)
      }
      label()
    })
    label()
    post.prepend(button)
  }
}
</script>`
}
