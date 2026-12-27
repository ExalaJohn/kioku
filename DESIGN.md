\# Kioku — Design \& Logical UX Specification



\## 1. Visual Identity (Washi \& Hanko)

\- \*\*Aesthetic:\*\* Modern Japanese stationery (Hobonichi / Muji inspired). Calm, flat, crisp, zero SaaS clutter, no purple pills, no heavy drop shadows, no gradients.

\- \*\*Brand Mark:\*\* A crisp square vermilion Hanko seal (`#C83E2B` in light, `#DF5A47` in dark) with `記` inside, paired with "Kioku" in serif typography.

\- \*\*Typography:\*\* Load `Noto Sans JP` (body \& UI) and `Noto Serif JP` (wordmark \& major page headings) from Google Fonts in `index.html`.

\- \*\*Geometry:\*\* Sharp-to-subtle corners (`rounded-md` max), flat surfaces, `1px` hairline borders (`border-border`), generous whitespace.



\## 2. Light \& Dark Theme Tokens

Define these CSS variables in `src/index.css` on `:root` (Light / Washi) and `.dark` (Dark / Sumi), and add `@custom-variant dark (\&:where(.dark, .dark \*));` for Tailwind v4:



\- `--bg`: `#F5F2EB` (light) | `#141413` (dark)

\- `--surface`: `#FCFBF8` (light) | `#1E1D1B` (dark)

\- `--surface-subtle`: `#EDE9DF` (light) | `#262522` (dark)

\- `--border`: `#DFD9CD` (light) | `#2F2D2A` (dark)

\- `--text`: `#1C1B18` (light) | `#EDE9E0` (dark)

\- `--text-muted`: `#6E6A61` (light) | `#9A9488` (dark)

\- `--accent`: `#2B4C7E` (Indigo, light) | `#749AD1` (Indigo, dark)

\- `--stamp`: `#C83E2B` (Vermilion, light) | `#DF5A47` (Vermilion, dark)

\- \*\*FSRS Rating Colors (muted Japanese pigments):\*\*

&#x20; - Again: `#C83E2B` / `#DF5A47` (Vermilion)

&#x20; - Hard: `#B8862D` / `#D4A44A` (Ochre)

&#x20; - Good: `#467355` / `#669977` (Matcha)

&#x20; - Easy: `#2B4C7E` / `#749AD1` (Indigo)



\*\*Theme Persistence:\*\*

\- Include a Sun/Moon toggle button in the header.

\- Default to system `prefers-color-scheme`, save manual overrides in `localStorage` under `kioku-theme`, and apply `.dark` to `<html>` before first paint (via a small inline script in `index.html`) so there is no white flash on reload.



\## 3. Logical UI \& Information Hierarchy

Every screen must prioritize the user's primary task and hide secondary controls until needed:



\- \*\*Navigation:\*\*

&#x20; - Desktop: Slim top header with Hanko `記` Kioku logo on the left; 3 clean tab links with underline active indicator (`Decks`, `Add Note`, `Note Types`); Sun/Moon toggle + subtle Account/Log Out menu on the right.

&#x20; - Mobile (`< 640px`): Slim top bar (Logo + Theme toggle + Log Out) and a fixed bottom tab bar (`Decks`, `Add`, `Types`) for thumb reach. Minimum touch target size: `44px`.

\- \*\*Decks Screen (Home — Study First):\*\*

&#x20; - Do NOT put a permanent giant "Create Deck" form blocking the top of the page.

&#x20; - Show a clean page header (`Decks` with muted `デッキ` sub-label) and a compact \*\*`+ New Deck`\*\* button on the right that toggles an inline input or compact modal.

&#x20; - Deck rows are the hero: Deck name on the left, due card count badge + primary \*\*Study\*\* action on the right, and a subtle delete icon with confirmation so you cannot accidentally wipe a deck.

&#x20; - Empty state: Single calm card explaining how to create your first deck.

\- \*\*Add Note Screen (Fast Entry Flow):\*\*

&#x20; - Top control bar places \*\*Note Type\*\* and \*\*Deck\*\* dropdowns side-by-side so the relationship is obvious (`Note Type` controls the fields; `Deck` controls where the card goes).

&#x20; - Remember the last-used Note Type and Deck during the session.

&#x20; - Stack each field cleanly with its label on the left and a compact `<>` Visual/Raw HTML toggle on the right.

&#x20; - Keep \*\*Save Note\*\* anchored and obvious; after saving, clear the field inputs, show a brief non-blocking toast (`Note saved`), and stay on the Add screen for rapid card entry.

\- \*\*Note Types Screen (Configuration — Out of the Way):\*\*

&#x20; - Select a Note Type at the top/left (plus `+ New Note Type`).

&#x20; - Organize editing into 3 clear tabs instead of one long messy form: \*\*Fields\*\*, \*\*Card Templates (Front / Back)\*\*, and \*\*Styling (CSS)\*\*.

\- \*\*Study Screen (Zero Distraction):\*\*

&#x20; - Hide main app navigation during review.

&#x20; - Slim top bar: Back to Decks, remaining due count, and secondary actions (\*\*Undo\*\*, \*\*Bury\*\*, \*\*Suspend\*\*).

&#x20; - Center canvas: Sandboxed card `iframe` that automatically inherits the active Light/Dark `--surface` and `--text` colors so dark mode never flashes a white card.

&#x20; - Bottom thumb zone: Full-width \*\*Show Answer\*\* button before flip; 4 evenly spaced FSRS rating buttons (\*\*Again / Hard / Good / Easy\*\*) with predicted intervals after flip.

\- \*\*Feedback:\*\* Never show raw Postgres/technical errors when a clear message works; always confirm destructive deletes.

