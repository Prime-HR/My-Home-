# TikTok sign-in and posting — setup

`/tiktok-tool` now really signs in with TikTok (Login Kit) and posts videos (Content Posting API).
The secret parts run on Vercel in `api/tiktok/[action].js`; the page never sees a token.

## 1. Vercel environment variables (Project → Settings → Environment Variables)

| Name | Value |
|---|---|
| `TIKTOK_CLIENT_KEY` | Client key from developers.tiktok.com → AI FOR GHANA → **Sandbox** (while testing) or **Production** (after approval) |
| `TIKTOK_CLIENT_SECRET` | Client secret from the same place |
| `SESSION_SECRET` | Any long random text (40+ characters). Encrypts the sign-in cookie. |
| `TIKTOK_REDIRECT_URI` | Optional. Default `https://www.raufhusein.site/tiktok-tool` |

Type the values into Vercel yourself. Never put them in a file or commit them.
After adding or changing them, **redeploy** (Deployments → ⋯ → Redeploy) so the function picks them up.

## 2. TikTok Sandbox (for the demo video TikTok asks for)

On developers.tiktok.com → AI FOR GHANA → **Sandbox** tab:
1. Add **Login Kit** with Redirect URI `https://www.raufhusein.site/tiktok-tool`.
2. Add **Content Posting API** and turn on **Direct Post**.
3. Scopes: `user.info.basic`, `video.publish`, `video.upload`.
4. **Target users**: add the TikTok account you will post to (e.g. @aiforghana).
5. Put the Sandbox client key/secret in Vercel (step 1) and redeploy.

Until the app is approved, TikTok only allows posting to a **private** account as **Only me**
(set the TikTok account to private in the TikTok app for the demo). The page explains this if TikTok refuses.

## 3. Record the demo (one take, screen recording)

1. Open `https://www.raufhusein.site/tiktok-tool` (show the address bar).
2. Click **Sign in with TikTok**, log in, allow the permissions → back on the page it shows "Posting to …".
3. Choose a video (the preview plays), edit the caption, choose **Who can view** = Only me,
   tick Comment, leave Disclose off, show the consent line, click **Post to TikTok**.
4. Wait for **Posted**, then open the TikTok app/profile and show the video.
5. Switch to **Send to my TikTok inbox**, post again, show the inbox notification in TikTok.
6. Upload this recording as the demo video, then submit.

## 4. Checks

`node --test tests/tiktok.test.js` — 20 tests against a fake TikTok (sign-in, state check, encrypted cookie,
token refresh, privacy rules, commercial-content rules, chunk sizes, inbox drafts, errors, upload proxy safety).
