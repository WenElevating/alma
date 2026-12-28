// First run: camera-first pairing gate. Scan the QR from the Mac's
// Settings → Remote Access, or paste the link. Settings presents it again
// to add another Mac.

package me.yetone.alma.pairing

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import me.yetone.alma.R
import me.yetone.alma.app.AppModel
import me.yetone.alma.design.*
import me.yetone.alma.support.Haptics

@Composable
fun PairingView(app: AppModel, onDone: (() -> Unit)? = null) {
    var scanning by remember { mutableStateOf(false) }
    var pasting by remember { mutableStateOf(false) }
    var pasted by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    var pendingTrust by remember { mutableStateOf<PairingLink?>(null) }

    fun finish(link: PairingLink, confirmedPin: String? = null) {
        try {
            app.pair(link, confirmedPin)
            Haptics.notify(Haptics.Notify.Success)
            onDone?.invoke()
        } catch (e: Throwable) {
            error = me.yetone.alma.support.ErrorText.of(e, e.toString())
        }
    }

    fun apply(raw: String) {
        val link = PairingLink.parse(raw)
        if (link == null) {
            error = "That isn't an Alma pairing link."
            Haptics.notify(Haptics.Notify.Error)
            return
        }
        if (pendingTrust != null || app.pendingPairingLink != null) return
        if (link.relayCertificate != null) {
            app.reviewingScannedRelay = true
            pendingTrust = link
        } else finish(link)
    }

    Box(Modifier.fillMaxSize().background(Theme.Surface.background).systemBarsPadding()) {
        Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally) {
            Spacer(Modifier.weight(1f))
            Image(
                me.yetone.alma.app.appIconPainter(me.yetone.alma.app.AppIconManager.displayDrawableRes(LocalDark.current), 88.dp),
                contentDescription = null,
                modifier = Modifier.size(88.dp).clip(RoundedCornerShape(22.dp)),
            )
            Spacer(Modifier.height(28.dp))
            T(if (onDone == null) "Alma" else "Add a Device", sysFont(34, FontWeight.Bold), Sys.label)
            Spacer(Modifier.height(6.dp))
            T(
                if (onDone == null) "Your computer's agent, in your pocket." else "Switch between your devices in Settings.",
                IosFont.body, Sys.secondaryLabel,
            )
            Spacer(Modifier.weight(1f))
            Column(Modifier.padding(horizontal = 24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                // `.frame(height: 50)` plus the bordered style's 7pt above and below:
                // measured 64pt on iOS.
                ProminentButton(Modifier.fillMaxWidth(), radius = 14.dp, height = 64.dp, onClick = { scanning = true }) {
                    IosLabel("Scan QR code", "qrcode.viewfinder", IosFont.body.semibold)
                }
                T(
                    "Paste a pairing link", IosFont.subheadline.medium, Sys.secondaryLabel,
                    Modifier.pressable { pasting = true }.padding(vertical = 6.dp),
                )
            }
            T(
                "On your computer, open Alma → Settings → Remote Access.", IosFont.footnote, Sys.tertiaryLabel,
                Modifier.padding(top = 18.dp, bottom = 24.dp), align = TextAlign.Center,
            )
        }
        if (onDone != null) {
            Box(
                Modifier.align(Alignment.TopEnd).padding(16.dp).size(30.dp).clip(CircleShape)
                    .background(Sys.primary.copy(alpha = 0.07f)).pressable { onDone() },
                contentAlignment = Alignment.Center,
            ) { Sym("xmark", 13.dp, Sys.secondaryLabel, contentDescription = "Close") }
        }
    }

    FullScreenCover(scanning, { scanning = false }, darkTop = true) {
        QRScannerView(onCode = { code -> scanning = false; apply(code) }, onCancel = { scanning = false })
    }
    if (pasting) {
        IosAlert(
            title = "Paste pairing link",
            buttons = listOf(
                AlertButton("Cancel", AlertButton.Role.Cancel) { pasted = "" },
                AlertButton("Connect") { apply(pasted); pasted = "" },
            ),
            onDismiss = { pasting = false },
            field = AlertField("alma://connect?…", pasted, { pasted = it }, autocap = false),
        )
    }
    DisposableEffect(app) {
        onDispose { if (pendingTrust != null) app.reviewingScannedRelay = false }
    }
    pendingTrust?.let { link ->
        RelayCertificateAlert(link, onDismiss = {
            pendingTrust = null
            app.reviewingScannedRelay = false
        }) { pin -> finish(link, pin) }
    }
    error?.let { msg ->
        IosAlert("Couldn't pair", msg, listOf(AlertButton("OK") { error = null }), onDismiss = { error = null })
    }
}

/** Shared by camera, paste and deep links. A fingerprint in a link is a request, not consent. */
@Composable
internal fun RelayCertificateAlert(link: PairingLink, onDismiss: () -> Unit, onTrust: (String) -> Unit) {
    val authority = requireNotNull(link.relayCertificate).authority
    val pin = requireNotNull(link.relayCertSha256)
    key(link) {
        AlertDialog(
            onDismissRequest = onDismiss,
            containerColor = Theme.Palette.popover,
            title = {
                FullRateWindow()
                T("Trust this relay certificate?", IosFont.headline, Sys.label)
            },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(authority, style = IosFont.body.semibold, color = Sys.label)
                    T("Check this SHA-256 fingerprint on your computer. Cancel if it differs.", IosFont.subheadline, Sys.secondaryLabel)
                    Text(pin, style = IosFont.footnote.monospaced, color = Sys.label)
                    T("Trust applies only to this pairing. Forget the device to revoke it.", IosFont.subheadline, Sys.secondaryLabel)
                }
            },
            dismissButton = { TextButton(onClick = onDismiss) { T("Cancel", IosFont.body, Theme.accent) } },
            confirmButton = {
                TextButton(onClick = { onDismiss(); onTrust(pin) }) { T("Trust and Connect", IosFont.body.semibold, Theme.accent) }
            },
        )
    }
}
