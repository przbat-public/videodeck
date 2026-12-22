# DESIGN.md — videodeck design contract

The single contract for how videodeck looks and reads. Agents and humans
changing the UI follow this file. It describes what the code already does,
not aspirations: every color, component and rule below exists in the app.

## 1. Brand

A self-hosted tool for searching and browsing YouTube videos downloaded with
yt-dlp. The interface is quiet and functional: a light gray workspace,
white cards, one indigo accent, nothing decorative. Polish is the home
language; the UI ships pl and en catalogs with full parity.

Personality: precise, compact, dark-mode native. No gradients, no emoji
decoration, no marketing voice.

## 2. Palette

Tokens live in `client/src/index.css` and are the only source of color.
Components must never hardcode a color: pick a token, or extend the token
set. One `:root` block declares every token once. A value that changes
between the themes is written as `light-dark(<light>, <dark>)`, which
resolves against the used `color-scheme`; a token that reads the same in
both themes stays a single literal, so a light value cannot drift away from
its dark twin.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--color-bg` | `#f5f5f5` | `#16181c` | page background |
| `--color-bg-soft` | `#f0f0f0` | `#23262d` | muted fills, table stripes |
| `--color-surface` | `#fff` | `#1d1f24` | cards, inputs, panels |
| `--color-text` | `#333` | `#e6e6e6` | body text |
| `--color-text-muted` | `#666` | `#9aa0a6` | secondary text |
| `--color-border` | `#e0e0e0` | `#3a3d45` | borders, dividers |
| `--color-primary` | `#5a5fd8` | `#5a5fd8` | accent, primary buttons |
| `--color-primary-hover` | `#4b56c9` | `#4b56c9` | accent hover |
| `--color-primary-text` | `#4449b3` | `#a5adff` | accent used as text: links, checked options |
| `--color-primary-soft` | `#eef0ff` | `#2e3352` | accent-tinted fills |
| `--color-focus` | `#5a5fd8` | `#5a5fd8` | focus ring |
| `--color-halo` | `#667eea` | `#667eea` | base indigo of the soft halos and the primary button glow |
| `--color-focus-ring` | `rgba(102, 126, 234, 0.2)` | `rgba(165, 173, 255, 0.3)` | soft halo on focused controls (checkbox, select trigger) |
| `--shadow-card` | `0 2px 8px rgba(0, 0, 0, 0.1)` | `0 2px 8px rgba(0, 0, 0, 0.45)` | search bar, detail panels, queue controls |
| `--shadow-popover` | `0 8px 24px rgba(30, 30, 60, 0.16)` | `0 8px 24px rgba(0, 0, 0, 0.55)` | Select and Menu dropdowns |
| `--color-backdrop` | `rgba(0, 0, 0, 0.5)` | `rgba(0, 0, 0, 0.65)` | the wash a modal dialog lays over the page behind it |

Rows whose Light and Dark entries match are single literals in the
stylesheet, not pairs. The table lists the resolved value either way.

Semantic colors keep white-on-color text and do not change with the theme:
success `#28a745`/`#218838`, danger `#dc3545`/`#c82333`, info `#17a2b8`/`#138496`,
warning `#ffc107`/`#e0a800` (update button), secondary `#5a6268`/`#495057`
(cancel button). Their soft backgrounds do change (`--color-danger-bg`,
`--color-info-bg`, `--color-warning-*`), as do the danger and warning text
tokens.

Toasts carry their own pair, because they sit above the page rather than in
it: `--color-toast-bg` (`#363636`, dark `#2b2f36`) and `--color-toast-text`
(`#fff`, dark `#e6e6e6`). Their icon colors reuse `--color-success` and
`--color-danger`, so a toast never spells a color of its own.

Rules:

- White text on `--color-primary` must stay at least 4.5:1 (WCAG AA). That
  is why the primary stays `#5a5fd8` in both themes.
- Alerts use the semantic soft backgrounds, never raw colors.
- Shadows are tokens too: `--shadow-card` and `--shadow-popover` hold the two
  elevations, and a shadow tinted by the control it sits under mixes the color
  from that token (`color-mix(in srgb, var(--color-info) 30%, transparent)` on
  the download button). No `box-shadow` spells a color out.
- Nothing is decorative. The video player and the 16:9 thumbnail frame
  behind a card's image are the two allowed black surfaces.

## 3. Dark theme

`:root` allows both schemes (`color-scheme: light dark`), so `light-dark()`
follows the OS until a choice is stored. A stored choice arrives as
`data-theme` on `<html>`, where two small blocks,
`:root[data-theme='light']` and `:root[data-theme='dark']`, override the
`color-scheme` only; the palette itself is never duplicated. `useTheme`
resolves system/light/dark and persists the choice under `videodeck-theme`.
An inline script in `client/index.html` reads that key before the stylesheet
loads, so the first frame is already themed instead of flashing light.

Every component must look right in both themes: tokens handle color, shadows
deepen in dark, nothing hardcodes `#fff` or light grays. New surfaces get
tokens, never theme hacks.

## 4. Typography

System stack, no webfonts: `-apple-system, BlinkMacSystemFont, Segoe UI,
Roboto, Oxygen, Ubuntu, Cantarell, Fira Sans, Droid Sans, Helvetica Neue,
sans-serif`. Sizes stay in the 0.75-2rem range: 0.75rem menu section labels, 0.78rem badges, 0.8rem metadata, 0.9rem
labels, 1rem body, 1.1-1.2rem titles, 1.5rem section headings, and the
console heading at `clamp(1.4rem, 1rem + 1.4vw, 2rem)`, which is the largest
text in the app. The top bar carries no wordmark, only the brand icon, so
nothing there scales with the viewport. Weights: 500
for muted labels, 600-700 for headings and buttons. Nothing italic.
Uppercase is kept for small labels: the channel console's column headers
and the section labels in the Select and Menu dropdowns.

## 5. Layout and spacing

- Max content width 1400px, centered, 2rem page padding. The top bar
  shares that rhythm: 2rem above it (1rem on a phone, half the rhythm),
  so the space over the bar reads the same as the space under it.
- Cards: 8px radius (`--radius-card`), 1rem padding, no shadow. Titles and
  snippets clamp to two lines, and the grid rows share one height, so
  every card in a result page is the same size. The panels that frame a page
  instead of holding a result (the search bar, the detail sections, the queue
  controls) do carry `--shadow-card`, and the two floating menus and the modal
  dialog share `--shadow-popover`; both tokens from section 2 and both deeper in
  dark mode.
- Gaps come from 0.25/0.35/0.5/0.75/1/1.5rem. 0.75rem is the usual gap
  between controls, 1rem separates groups, and the result grid uses 1.5rem.
- Controls are compact: 0.75rem vertical padding on inputs and buttons,
  0.3-0.55rem on small buttons.
- Rows in the channel's video list start from a 58px estimate and take
  their measured height, so a long title, a running job's progress bar or
  an error log grows its row instead of overlapping the next one.

## 6. Components

Eight shared primitives in `client/src/components/ui/`:

- **Button**: variants `neutral`, the default (border, surface), `primary`
  (accent, white text), `success` and `danger`. Sizes: default and `small`. Disabled state at 60%
  opacity. Always a real `<button>`. Forwards a `ref`, so Radix `asChild`
  triggers (like the tooltip) can wrap it.
- **Select** — Radix-based combobox styled like the inputs; used for sort,
  category and channel. Options in a portal, checked option marked.
  Keyboard focus draws an inset ring inside the list; mouse hover stays a
  plain highlight.
- **Menu** — Radix DropdownMenu behind thin wrappers: trigger, content,
  items, checkbox items, link items (a real `<a>` through `asChild`, for
  entries that navigate), section labels and separators, all styled like the
  Select dropdown. The top bar gear menu (navigation, index actions,
  theme, language) composes it. Checkbox items keep the menu open on
  toggle; the same inset-ring focus rule as Select applies.
- **Checkbox** — Radix checkbox: a real button with the checkbox role, an
  18px box with `--color-primary` check state and a visible focus ring.
  The row is a `<label>`, so the text toggles too.
- **Tooltip** — Radix tooltip (trigger + content, self-contained, 300ms
  delay) replacing native `title` attributes. Inverted
  `--color-text`/`--color-surface` tokens, readable in both themes.
  Non-interactive triggers carry `tabIndex={0}` so keyboard users reach
  the info; new code never adds a native `title`.
- **ErrorMessage** — page-level banner or `compact` inline form; role
  `alert`, danger-soft background, danger text.
- **Loading** — centered spinner plus an optional label; the only loading
  pattern, no skeletons.
- **Modal** — a real `<dialog>` opened with `showModal()`, so the browser owns
  the top layer, the backdrop, the focus trap and Escape. The panel is `min(44rem,
  100vw - 2rem)` wide, the point where the config form's longest labels stop
  wrapping, and it scrolls inside itself when the form is taller than the
  screen. The caller mounts it to open it and unmounts it to close it: Escape
  and the panel's own buttons all run through the same `onClose`, and focus goes
  back to the control that opened the dialog. A click on the backdrop leaves the form alone, because
  half-filled fields should not lose their edits to a stray click. The page
  behind does not scroll while a dialog is open (`html:has(.ui-modal[open])`
  in App.css), and the room of its scrollbar is kept. The config
  form on the channel console (`/download`) is its first user. The second
  is the confirmation dialog a gear menu item opens when it registers
  `confirm`, as Rebuild indices does. It shows the message, then a Cancel
  button, placed first so the browser focuses it, and a `danger` button that
  runs the action.

Composite patterns: top bar (brand icon, back link on the detail page,
gear menu), skip link (the first focusable element in the shell, off screen
until it has focus, pointing at the landmark every route marks with
`MAIN_CONTENT_ID`), search bar (input + selects), video card
(thumbnail, title, muted metadata; a video without a thumbnail keeps the
16:9 frame with a muted `ImageOff` icon, named "no thumbnail" through
i18n), queue item (status line, progress bar
while running, log on errors — the server drops the routine progress
lines before they reach the log), detail player (70% width, poster,
subtitle tracks), outage banner (a dependency is gone: one sentence that
names what is off and what still works, plus a retry), arrival notice (a drive
appeared: the count and one action, with a clipped live region beside it for
the announcement). All live in `client/src/components/` and reuse the tokens.

The summary section of the video page (`VideoSummary`) reads a stored summary
when the page opens and makes one only on a click:

```mermaid
flowchart TD
  Open["Video page opens"] --> Subs{"Video has a subtitle file?"}
  Subs -- no --> Hidden["No summary section"]
  Subs -- yes --> Get["GET /api/videos/:baseName/summary"]
  Get -- "404" --> Hidden
  Get -- "none, canGenerate false" --> Hidden
  Get -- "ready" --> Shown["Stored summary shown"]
  Get -- "other failure" --> LoadError["Error message"]
  Get -- "none, canGenerate true" --> Button["Generate summary button"]
  Button -->|"click"| Post["POST /api/videos/:baseName/summary,<br/>status text: Generating summary..."]
  Post -- "ready" --> Made["New summary shown"]
  Post -- "failure" --> Retry["Error message,<br/>the button stays for a retry"]
  Retry -->|"click"| Post
```

The outage banner is the shell's `role="status"` strip under the top bar. It
is one of the two places allowed to hold a connection for state:
`useServerHealth` asks `GET /api/health` every 10 s, on focus and on the retry
button, and writes the answer into the
`client/src/utils/elasticsearchStatus.ts` store. Pages and the menu read that
store instead of polling, and a `503` with
`code: 'elasticsearch_unavailable'` reports itself there too, so the banner
appears in the same tick as the failure that caused it.

Which message the banner shows, including the read-only one for a cluster
that refuses writes, and what feeds its store:

```mermaid
flowchart TD
  Poll["GET /api/health every 10 s while the tab is visible,<br/>on window focus and on Check again"] --> Store["Elasticsearch status store"]
  StatusPage["The elasticsearch field of GET /api/status,<br/>which the channel console reads"] --> Store
  Failed["Any API answer with<br/>code elasticsearch_unavailable"] --> Store
  Store --> Down{"Elasticsearch down?"}
  Down -- yes --> Outage["Outage banner:<br/>search and indexing are off"]
  Down -- no --> Refused{"Last health answer says<br/>writes: refused?"}
  Refused -- yes --> ReadOnly["Read-only banner: once writes work again,<br/>run Refresh index with missing only unchecked"]
  Refused -- no --> Empty["No banner,<br/>the status region stays empty"]
```

Live library state follows the same shape: one store, and no page polls.

- `client/src/utils/libraryStream.ts` holds `GET /api/events` open for the
  session: a fetch with a body reader, frames validated against
  `libraryEventSchema`, and a reconnect backoff that doubles to 30 s and resets
  only on a delivered frame. It is the client's only long-lived connection. A
  hidden tab lets it go and the next visible one reopens it, because the
  opening frame carries the whole library; the health poll carries the revision
  in between, so a tab without the stream degrades to a slower page instead of
  a blind one.
- `client/src/utils/libraryStatus.ts` keeps the revision, the folder list and
  what each frame brought. It computes the arrival itself rather than trusting
  the frame's `added`: the server computes that per connection, so a tab that
  was hidden or asleep comes back to an opening frame with no delta and would
  never hear that a drive arrived.
- `LibraryNotice` offers one action for those arrivals, the reindex with
  `onlyMissing`. The sentence reaches a screen reader through
  `client/src/components/LibraryAnnouncer.tsx`, a `role="status"` region that
  is always mounted and clipped rather than hidden: a live region created
  together with its text is not announced.
- The revision is the only re-read trigger the data hooks need.
  `useLibraryReadKey` returns `null` until the first value is known, bounded by
  a grace period so a server that never answers still gets asked, and the
  revision after that; each hook reads once per key. Reading at mount and again
  when the first value lands would mean two full passes over the disks for one
  screen, and the server builds an answer before it caches it.

Data tables (the channel console on `/download`) follow one shape:

- A real `<table>` with a `<caption>` that sums the rows on screen,
  `<th scope="col">` headers and `aria-sort` on the one sortable column.
- The header row sticks while the table scrolls past. Its offset is the
  sticky queue bar's own height (`--channel-queue-bar-height`, published by
  a `ResizeObserver` on the bar), because the bar wraps on narrower screens
  and a hardcoded offset would hide the header behind it. The card that
  wraps the table uses `overflow: clip`, not `hidden`: a scroll container
  there would pin the header in place.
- Every queue action lives in one `Menu` behind a `⋯` trigger with an
  `aria-label`; the row itself carries no action button beyond the expand
  toggle. Buttons per row are what made the old stacked sections unreadable,
  and one menu keeps the keyboard order short. The entries keep a fixed
  order: the playlist fetch first (Download playlist, or Update playlist
  once `list.json` exists), then the two updates and the download, which
  appear only once `list.json` exists, then the repairs (missing files,
  comments, the archive), then cancel, the config form and the search link.
  A collection has no playlist entry and no download.
- A cell that carries several numbers stacks them, one plain line each: the
  total first, then what needs doing in the warning colour. A pill per number
  made the column a row of chips that wrapped unpredictably.
- The expanded row continues the table: it has no header of its own (the row
  names the channel, shows its warnings and carries the actions) and no
  nested card. It holds the channel's videos, and a channel without a
  `config.json` says so in one line. Editing that file is the menu's
  `Edytuj config.json` entry, which opens a modal dialog: the sheet keeps
  rendering whatever list it was showing, so closing the form never means
  hiding videos first.
- The "search in this channel" entry carries the channel name, because that
  is what the search filters by (`channelName.keyword`). The name comes from
  the `folders` map of `GET /api/videos/channels`, so a folder whose videos
  are not indexed has no name and the entry is left out rather than pointing
  at a filter that matches nothing. The entry is a router `Link` (still a
  real `<a>` for middle click and new tabs) so the click stays client side.
- A row that is working reports `aria-busy`, disables its own controls and
  shows the working chip until the action settles.

Icons come from **lucide-react** (stroke icons on the 24px grid,
`currentColor`); no hand-drawn paths and no icon fonts.

Deliberate exceptions to "primitives first", kept for density and purpose:
the inline text buttons in comment threads, and the per-row action buttons
in the video list (update, cancel, download), which use the semantic
warning/secondary/info tokens.

## 7. Motion

Almost none. Transitions are 0.15-0.3s on hover, focus and backgrounds.
`prefers-reduced-motion` collapses every animation and transition. No
entrance animations, no parallax.

## 8. Accessibility

- Focus: `:focus-visible` gets a 3px `--color-focus` outline, 2px offset.
  Inputs may use a border-color focus instead. The page landmark is the one
  exception: the app focuses it after a route change so screen readers
  announce the new page, and the landmark carries `tabindex="-1"` (never a
  tab stop), so its ring is suppressed rather than shown as a stray border
  on load.
- Contrast: text at least 4.5:1, primary button text included. Muted text
  stays readable in dark mode (`#9aa0a6` on `#1d1f24`).
- Every input has an accessible name: `aria-label` or a linked `<label>`.
  Radix selects carry `aria-label`; the menu trigger carries the app menu
  label and the menu itself follows the APG menu button pattern.
- Every route names its document: the page renders a `<title>` and React
  hoists it into the head, so the tab, the history entry and a screen reader
  agree on where the reader is. The results route carries the search phrase.
- Every route renders exactly one `h1`, visually hidden with
  `.visually-hidden` where the visual hierarchy has no page title of its own
  (the results route, where the search bar is the anchor). Card titles stay
  `h3` under it.
- Error banners use `role="alert"`; toasts are additional, not the only
  signal.
- A control that is running an action says so: `aria-busy` on the region,
  the busy control disabled, and a visible chip. Nothing depends on the
  disabled state alone to explain itself.
- Media: the player includes subtitle tracks; `useMediaCaption` is the one
  deliberate ignore, documented inline.

## 9. Voice and tone

UI copy lives in the i18n catalogs (`client/src/i18n/locales/`), Polish and
English, key parity enforced by `locales.test.ts`. Rules:

- Commands are verbs: Pobierz, Odśwież, Pauza.
- Labels are nouns or short phrases, never sentences with periods.
- Errors say what failed and what to do: "Nie udało się wyszukać filmów".
- No exclamation marks, no emoji, no "please".
- New UI text gets both catalogs in the same change; never hardcode a
  string in a component.

## 10. File structure

- `client/src/index.css` — tokens, themes, resets, focus, motion.
- `client/src/App.css` — layout and component styles; colors only through
  tokens.
- `client/src/components/ui/` — the eight primitives.
- `client/src/components/` — composite components and pages.

Changing the design means changing tokens or components, never
copy-pasting styles. If a component needs a color that has no token, add
the token to `index.css` for both themes and mention it in this file.

## 11. Responsive

The client is mobile-first. Three breakpoints drive layout changes: 360px
(small phone), 768px (tablet portrait) and 1024px (desktop). The current
codebase implements the 768px one; the others are the contract for new
work.

- Every screen reflows at 360px without horizontal scrolling. Content
  stacks into one column before it shrinks, and grids use a
  `minmax(300px, 1fr)` floor or `1fr`.
- Touch targets are at least 44x44px wherever a pointer can hit them.
- Text inputs keep a 16px font size so iOS never auto-zooms on focus. The
  config form's inputs (`.config-input`, 0.95rem) do not meet it yet and
  are the open exception.
- No affordance depends on hover alone. Anything revealed on `:hover`
  also reveals on `:focus-visible`, or the affordance is decorative.
- Fluid type sizes use `clamp()` between the 360px and 1400px bounds.
  Fixed font sizes per breakpoint are the exception.
- Media keeps its aspect ratio: the player uses `aspect-ratio: 16/9`,
  thumbnails use percentage widths, nothing outgrows its container.
- Dark mode must read as well as light mode at every breakpoint.
- Long Polish titles and channel names truncate with ellipsis or wrap;
  they never overflow a card or a queue row.
- The channel console table collapses into one card per channel below
  768px: the header row is hidden, every cell prints its column name from
  `data-label`, the sticky header rule stops applying, and the row actions
  keep their 44px height. A table never scrolls sideways on a phone.
- New breakpoints, a changed grid floor or a removed hover affordance are
  a contract change: update this section and run the responsive-design
  skill audit.

The `.agents/skills/responsive-design` skill turns this section into a
workflow. The static scanner (`pnpm run ux:scan`) flags hover-only
reveals, removed focus outlines, buttons without a `type`, images without
`alt` and non-semantic click targets as review signals.
