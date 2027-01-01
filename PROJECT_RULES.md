# Kioku — Project Rules (v0.1)

## Identity
- App Name: Kioku
- Purpose: Personal Anki-style spaced repetition web app + Android PWA.

## Tech Stack
- React + TypeScript + Vite + Tailwind CSS v4 (`@tailwindcss/vite` plugin + `@import "tailwindcss";` in `src/index.css`).
- Spaced Repetition: `ts-fsrs` v6 using `await DefaultScheduler()` (defaults to FSRS-7; async factory). Do NOT implement SM-2.
  - Use `scheduler.newCard({ now })`, `scheduler.preview({ card, now })`, `scheduler.review({ card, grade, now })`, and `scheduler.rollback(...)`.
  - When loading `fsrs_state` from Supabase JSONB, convert stored ISO date strings (`dueAt`, `lastReviewAt`) back into `Date` objects before passing cards to `ts-fsrs`.
- Backend & Auth: Supabase (`@supabase/supabase-js`) using `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`. Never use `sb_secret_` keys in client code.

## Non-Negotiable Anki Data Architecture
- `notes` belong ONLY to a `note_type_id` (NEVER put a `deck_id` on `notes`).
- `cards` link to BOTH a `note_id` and a `deck_id`.
- `note_types` define custom field names (`fields` JSON array), `front_template`, `back_template`, and `css`.
- `notes.fields` stores a JSON object mapping field names to raw HTML strings.
- `revlog` is append-only except when Undo (`rollback()`) deletes the single undone log row.
- **Generic Row-Diff Undo Rule:** All mutations to collection tables (`note_types`, `deck_presets`, `decks`, `notes`, `cards`, `revlog`) MUST go through `withUndo` so Undo/Redo remains automatic and scalable. Do NOT wrap app/UI preferences, media/font uploads, backups, exports, or auth/account actions in `withUndo`.

## Exact Database Schema (`public`)
- `decks`: `id`, `user_id`, `name`, `created_at`
- `note_types`: `id`, `user_id`, `name`, `fields`, `front_template`, `back_template`, `css`, `created_at`
- `notes`: `id`, `user_id`, `note_type_id`, `fields`, `created_at` *(never `deck_id`)*
- `cards`: `id`, `user_id`, `note_id`, `deck_id`, `due`, `fsrs_state`, `suspended`, `buried_until`, `created_at`, `updated_at`
- `revlog`: `id`, `user_id`, `card_id`, `rating`, `fsrs_log`, `reviewed_at`
- `user_fonts`: `id`, `user_id`, `family_name`, `file_name`, `storage_path`, `created_at` *(Storage bucket: `fonts`)*

## Security Rules
- Sanitize HTML with `dompurify` before rendering inside the Visual editor.
- On the Study screen, ALWAYS render card HTML + Note Type CSS inside a sandboxed `<iframe sandbox="" srcDoc={...} />`. Never inject raw card HTML directly into React DOM.
- Keep all Supabase secrets in `.env` (gitignored).
