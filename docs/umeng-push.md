# Umeng U-Push phone notifications

Alma can deliver session-completion notifications to the Android phone app
through Umeng U-Push. The phone registers its U-Push `deviceToken` over the
paired encrypted tunnel (`POST /api/mobile/push-devices`, `provider: "umeng"`);
when a reply finishes while nobody is at this computer, the existing mobile
push policy routes it to `umeng-push.ts` (Node) or `internal/umengpush` (Go).

## Server credential

Put the U-Push app's **App Master Secret** in a local file beside the database
(the file is never committed and never logged):

- Windows: `%APPDATA%\Alma\umeng-push.json`
- Other: `<Alma data dir>/umeng-push.json`

```json
{
  "appKey": "6b33acf740f66539489cd411",
  "appMasterSecret": "<U-Push App Master Secret>"
}
```

The App Master Secret is the server send credential from the U-Push console,
not the client-side Message Secret in the Android build. If the file is
missing, phones can still register and other push channels keep working; Umeng
sends are skipped with one warning until the file is provided and Alma is
restarted.

For local integration tests, `ALMA_UMENG_PUSH_CONFIG` overrides the config path
and `ALMA_UMENG_PUSH_ENDPOINT` points the sender at a fake HTTP endpoint.
