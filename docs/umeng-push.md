# Umeng U-Push phone notifications

Alma can deliver session-completion notifications to the Android phone app
through Umeng U-Push. The phone registers its U-Push `deviceToken` over the
paired encrypted tunnel (`POST /api/mobile/push-devices`, `provider: "umeng"`).
The computer running the turn sends directly to U-Push. The phone can be
disconnected from Alma when the reply finishes.

## Desktop setting

In **Settings → General → Behavior → Phone notifications for completed replies**,
choose when this computer should notify its paired Android phones.

| Option | Stored value in `general.mobileCompletionPushMode` | Behavior |
| --- | --- | --- |
| When away from computer | `whenAway` | Send after 60 seconds without input, or 300 seconds if an Alma window has focus. This is the default for upgrades and unknown values. |
| After every reply | `always` | Send even while the user is typing or reading the same chat on this computer. |

The next successful interactive turn uses the saved setting. Desktop banners,
APNs, FCM, questions, approvals and background reports keep their own rules.
The phone must still allow completed replies. Muted Lead children, silent
responses, channel-mapped threads and hidden bot lanes stay silent. A persisted
tool result can complete a turn without assistant text. An intermediate tool
call, an interrupted attempt, an error or a cancellation cannot.

## Delivery and recovery

The Go host and Node child share `mobile_completion_outbox` in Alma's SQLite
database. Both use `server-go/internal/completionqueue/queries.json`. A unique
key covers the desktop, phone, thread and turn. A bridged turn retains its ID.
When an older execution path has no turn ID, the persisted assistant row ID
identifies the completion. The queue holds opaque phone keys and routing IDs.
It stores neither device tokens nor chat text. Delivery looks up the current
registration, sound preference and mute rules again before sending.

U-Push receives a generic completion notice and tap metadata. Tapping it opens
the original thread. The first notice in a phone's batch window goes out at
once. Further completions in that window share the most recent destination.
Both the local queue and the remote offline policy expire a notice 15 minutes
after completion. This deadline also applies to delayed batches.

Workers claim one job atomically before network I/O. A failed connection or
an explicit U-Push rejection with HTTP 429 or 5xx allows two more attempts
after 5 and 30 seconds. If acceptance is uncertain, including a lost response
or an interrupted send, the job becomes `unknown`. The worker does not replay
it. Queued jobs resume on startup. Terminal rows are retained for 24 hours
to suppress duplicates.

Look for `[CompletionPush]` in server logs for activity suppression, queue
decisions, attempt counts, state and duration. An `accepted` row and optional
`msg_id` indicate provider acceptance. Confirm final delivery separately with
U-Push device traces and a phone. A local test notification only verifies
the Android notification path. For a behavior rollback, restore the default
desktop option. A previously queued notification can still arrive before expiry.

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
