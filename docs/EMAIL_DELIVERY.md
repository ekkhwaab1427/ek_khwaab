# Verification email delivery

Signup and password-reset mail is sent by Supabase Auth, not by the app. If
readers never receive the confirmation link, the cause is almost always one of
these four settings.

## 1. Site URL and redirect allow-list

Supabase → **Authentication** → **URL Configuration**:

- **Site URL**: `https://ekkhwaab.in`
- **Redirect URLs** (one per line):

  ```text
  https://ekkhwaab.in/auth
  https://ekkhwaab.in/auth?**
  https://www.ekkhwaab.in/auth
  https://www.ekkhwaab.in/auth?**
  http://localhost:3000/auth
  http://localhost:3000/auth?**
  ```

The app now resolves email redirects to `VITE_SITE_URL` (canonical production)
for deployed builds and keeps localhost local for development. If the link
origin is not on this list, Supabase rejects the redirect and the reader gets
nothing useful.

## 2. Custom SMTP

Supabase's built-in mailer is **best-effort and heavily rate-limited**. It is
fine for a smoke test, not for production signups.

Supabase → **Authentication** → **Emails** → **SMTP Settings**:

| Field | Recommended value |
| --- | --- |
| Host | Your provider's SMTP host (Resend, Brevo, Postmark, SES…) |
| Port | `465` (implicit TLS) or `587` (STARTTLS) |
| Username | Provider SMTP username |
| Password | Provider SMTP key (store it only in Supabase) |
| Sender email | `no-reply@ekkhwaab.in` |
| Sender name | `Ek Khwaab` |

Use a domain you control and verify it with the provider. Add the DNS records
the provider gives you:

- **SPF** — authorises the provider to send for `ekkhwaab.in`.
- **DKIM** — signs the message so Gmail/Outlook trust it.
- **DMARC** — start with `v=DMARC1; p=none; rua=mailto:...` and tighten later.

Do not put SMTP credentials in `.env`, `render-api/.env`, or any `VITE_*`
variable. Only Supabase needs them.

## 3. Email templates

Supabase → **Authentication** → **Emails** → **Templates**.

Confirm signup and recovery templates must include the Supabase link variable:

```html
<a href="{{ .ConfirmationURL }}">Confirm your email</a>
```

Do not replace it with a hand-built URL. `ConfirmationURL` already contains the
one-time token and honours the redirect allow-list.

## 4. Rate limits

Supabase → **Authentication** → **Rate Limits**:

- Raise **Emails per hour** only after custom SMTP is working.
- Keep the per-address resend cooldown (the app shows a 60-second countdown).
- The app now recognises Supabase's `rate limit`, `smtp`, and `redirect`
  errors and shows an actionable message instead of the raw provider string.

## 5. Test checklist

1. Apply the URL configuration above.
2. Configure custom SMTP and send a test email from the Supabase dashboard.
3. Sign up with a **fresh** address that has never been used on the project.
4. Confirm the message arrives, the link opens `/auth?mode=signin&confirmed=true`,
   and the reader is signed in.
5. Use “Resend Confirmation Email” once and confirm the cooldown message.
6. Request a password reset and confirm the recovery link opens
   `/auth?mode=reset`.
7. Check Supabase → **Logs** → **Auth** for `error sending confirmation email`
   or `email rate limit exceeded`.

## Why “no email” can look like a code bug

`supabase.auth.signUp()` returns success even when:

- the address already belongs to a confirmed account (Supabase obfuscates this
  and sends no new mail), or
- the built-in mailer is throttled and the message is dropped.

The app now detects the existing-account case (`identities.length === 0`) and
tells the reader to sign in. Rate-limit and SMTP failures are translated in
`src/lib/auth.service.ts` via `explainAuthEmailError()`.

## Current project facts

- Auth is enabled, signup is enabled, and `mailer_autoconfirm` is `false`; email
  confirmation is therefore required before the first sign-in.
- The live project is `pbotpkpdqvtagkwbpaxz` (`https://pbotpkpdqvtagkwbpaxz.supabase.co`).
- `supabase/config.toml` was pointing at a different project ID; it now matches
  the live project.
