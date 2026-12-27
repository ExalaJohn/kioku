\# Kioku — Project Rules (v0.1)



\## Identity

\- App Name: Kioku

\- Purpose: Personal Anki-style spaced repetition web app + Android PWA.



\## Tech Stack

\- React + TypeScript + Vite + Tailwind CSS v4 (`@tailwindcss/vite` plugin + `@import "tailwindcss";` in `src/index.css`).

\- Spaced Repetition: `ts-fsrs` v6 using `await DefaultScheduler()` (defaults to FSRS-7; async factory). Do NOT implement SM-2.

&#x20; - Use `scheduler.newCard({ now })`, `scheduler.preview({ card, now })`, `scheduler.review({ card, grade, now })`, and `scheduler.rollback(...)`.

&#x20; - When loading `fsrs\_state` from Supabase JSONB, convert stored ISO date strings (`dueAt`, `lastReviewAt`) back into `Date` objects before passing cards to `ts-fsrs`.

\- Backend \& Auth: Supabase (`@supabase/supabase-js`) using `VITE\_SUPABASE\_URL` and `VITE\_SUPABASE\_PUBLISHABLE\_KEY`. Never use `sb\_secret\_` keys in client code.



\## Non-Negotiable Anki Data Architecture

\- `notes` belong ONLY to a `note\_type\_id` (NEVER put a `deck\_id` on `notes`).

\- `cards` link to BOTH a `note\_id` and a `deck\_id`.

\- `note\_types` define custom field names (`fields` JSON array), `front\_template`, `back\_template`, and `css`.

\- `notes.fields` stores a JSON object mapping field names to raw HTML strings.

\- `revlog` is append-only except when Undo (`rollback()`) deletes the single undone log row.



\## Security Rules

\- Sanitize HTML with `dompurify` before rendering inside the Visual editor.

\- On the Study screen, ALWAYS render card HTML + Note Type CSS inside a sandboxed `<iframe sandbox="" srcDoc={...} />`. Never inject raw card HTML directly into React DOM.

\- Keep all Supabase secrets in `.env` (gitignored).

