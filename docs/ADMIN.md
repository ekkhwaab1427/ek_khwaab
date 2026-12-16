# Admin desk

The editor's desk lives at **`/admin`**. It is intentionally private: the route
is `noindex`, is disallowed in `robots.txt`, and is never added to the sitemap or
the prerender list.

## What it shows

- **Poets** — pen names in `public_shayars`.
- **Shayaris** — verses in `poems`.
- **Daad** — appreciations in `poem_likes`.
- **Hashiya** — comments in `comments`.
- **New poets / active poets (7 days)** — growth and publishing activity.
- **Best shayaris** — the eight verses with the most daad. Editors can pin or
  unpin any verse.
- **Top poets** — verses and daad grouped by poet.
- **New voices** and **latest activity** — the most recent profiles and verses.

## Access model

Two trusted paths are supported:

1. `app_metadata.role = "admin"` on the Supabase auth user. This is set from the
   Supabase dashboard or the service role and is included in the JWT. The
   frontend and `public.is_app_admin()` both accept it.
2. A row in `public.app_admins` after the admin migration is applied. The
   `public.is_app_admin()` RPC checks this table.

`app_metadata` is preferred for the first editor because it needs no SQL.

The browser check is a **UX gate**, not the security boundary. The boundary is:

- `admin_dashboard()` and `admin_set_poem_priority()` verify `is_app_admin()`
  inside the database.
- `app_admins` has RLS enabled and no browser policies.
- The service-role key never goes into the frontend.

## Bootstrap the first editor

### Option A — dashboard claim (fastest)

1. Supabase → **Authentication** → **Users**.
2. Open the owner account.
3. Set **App metadata** to:

   ```json
   { "role": "admin" }
   ```

4. Sign out of the site and sign back in so the refreshed JWT carries the claim.
5. Open `https://ekkhwaab.in/admin`.

### Option B — allow-list table (after the migration)

```sql
insert into public.app_admins (auth_user_id, note)
select id, 'owner'
from auth.users
where email = 'you@example.com'
on conflict (auth_user_id) do nothing;
```

Sign out and back in, then open `/admin`.

## Apply the migration

For the full production migration stack (security hardening, auth triggers, high-concurrency feed RPCs, Hum-Nawa rooms, and Editor's Desk moderation):

```text
supabase/APPLY_IN_SUPABASE_SQL_EDITOR.sql
```

Paste that single idempotent file into the Supabase **SQL Editor** and click **Run**, or apply migrations incrementally:

```text
supabase/migrations/2026120401_admin_desk.sql
supabase/migrations/2026121601_admin_desk_moderation.sql
```

Or via CLI:

```bash
supabase link --project-ref pbotpkpdqvtagkwbpaxz
supabase db push
```

The admin desk migrations add:

- `public.app_admins` & `public.is_app_admin(uuid)`
- `poems.is_featured`, `poems.priority`, and `enforce_poem_publish_rate()` admin exemption
- `safe_poems_feed.is_featured` / `priority` and priority-aware `get_feed_page(...)`
- `public.admin_dashboard()`, `admin_set_poem_priority(...)`, `admin_list_poems(...)`, `admin_delete_poem(...)`, `admin_list_reports()`, `admin_resolve_report(...)`
- Admin RLS policies on `poems` and `content_reports`

## Batch publishing curated shayaris

Never store admin passwords inside git. Once the editor account is created and confirmed in Supabase:

```bash
ADMIN_EMAIL="dikshanti@ekkhwaab.com" ADMIN_PASSWORD="<your-password>" node scripts/publish-batch.mjs
```

### Verify

```sql
select public.is_app_admin();       -- true for the editor
select public.admin_dashboard();    -- one jsonb summary
select * from public.get_feed_page(null, null, null, 5);
```

## Publishing and prioritisation

The desk publishes through the normal `poems` INSERT policy as the editor's own
pen name. This means:

- The editor must have a `public_shayars` row. If the auth account was created
  from the dashboard, the first publish heals the profile automatically (the
  private vault row is created first, then the public profile).
- Pinned posts carry `__ek_featured` in `seed_words` **and** set
  `is_featured = true` / `priority = 100` after the migration. The marker keeps
  the feature working before the migration is deployed.
- The feed reads pinned rows separately on the first page, so an old pinned
  verse still appears above the chronological stream.
- `get_feed_page()` orders by `is_featured DESC, priority DESC, created_at DESC`
  once the migration is live.

## Troubleshooting

| Symptom | Meaning | Fix |
| --- | --- | --- |
| “This account … does not have the editor role” | The JWT has no admin claim. | Set `app_metadata.role = admin`, sign out, sign in. |
| Pin button says the migration is missing | `admin_set_poem_priority` is not deployed. | Apply `2026120401_admin_desk.sql`. |
| Analytics show zero with a read error | The project is still on the legacy schema and RLS blocks a count. | Apply the admin migration (the RPC path reads server-side). |
| “editor access required” from SQL | `is_app_admin()` returned false for the SQL session. | Run the probe while authenticated as the editor, or inspect `app_admins`. |
| Publishing says “row-level security” | The editor has no public poet profile yet and the heal failed. | Check `private_user_vault` and `public_shayars`; publish once more after applying the auth-trigger migration. |

Email confirmation delivery is a separate Supabase setting. See
[`EMAIL_DELIVERY.md`](./EMAIL_DELIVERY.md).
