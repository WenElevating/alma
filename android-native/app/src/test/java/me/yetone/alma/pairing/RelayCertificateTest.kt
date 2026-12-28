package me.yetone.alma.pairing

import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.Assert.*
import org.junit.Test
import java.net.URI
import java.time.Instant

class RelayCertificateTest {
    private val hash = "abcdef01".repeat(8)
    private val link = "alma://connect?u=https%3A%2F%2F127.0.0.1%3A8443%2Fr&k=secret&e2e=1"

    @Test fun anImportedFingerprintNeedsExplicitMatchingConsentBeforeSaving() {
        val imported = PairingLink.parse("$link&relayCertSha256=$hash")!!
        assertEquals(hash, imported.relayCertSha256)
        assertEquals("127.0.0.1:8443", imported.relayCertificate!!.authority)
        assertThrows(IllegalArgumentException::class.java) { PairingStore.save(imported) }
        assertThrows(IllegalArgumentException::class.java) { PairingStore.save(imported, "0".repeat(64)) }
        assertNull(PairingLink.parse(link)!!.relayCertificate)
        assertNull(PairingLink.parse("alma://connect?u=http://192.168.1.4:23001")!!.relayCertificate)
    }

    @Test fun anOldLinkCannotClearATrustDecisionUntilThePairingIsForgotten() {
        val approved = PairingLink.parse("$link&relayCertSha256=$hash")!!
        val saved = Pairing("test", approved, Instant.EPOCH)
        val ordinary = PairingLink.parse(link)!!
        assertThrows(IllegalArgumentException::class.java) { PairingStore.previousForSave(listOf(saved), ordinary) }
        assertThrows(IllegalArgumentException::class.java) {
            PairingStore.previousForSave(listOf(saved), ordinary.copy(target = URI("https://127.0.0.1:8443/r/")))
        }
        assertSame(saved, PairingStore.previousForSave(listOf(saved), approved.copy(relayCertSha256 = "2".repeat(64))))
        assertNull(PairingStore.previousForSave(listOf(saved), ordinary.copy(code = "another")))
        assertNull(PairingStore.previousForSave(emptyList(), ordinary))
    }

    @Test fun theExceptionCanOnlyBeUsedAtThisTlsEndpoint() {
        val pin = PairingLink.parse("$link&relayCertSha256=$hash")!!.relayCertificate!!
        val client = OkHttpClient()
        for (other in listOf("https://127.0.0.1", "https://localhost:8443", "http://127.0.0.1:8443")) {
            assertThrows(IllegalArgumentException::class.java) {
                pin.presenceCall(client, Request.Builder().url(other).build())
            }
            assertThrows(IllegalArgumentException::class.java) {
                pin.webSocketFactory(URI(other.replace("http", "ws")))
            }
        }
        val implicit = PairingLink.parse("$link&relayCertSha256=$hash".replace("%3A8443", ""))!!.relayCertificate!!
        assertEquals("127.0.0.1:443", implicit.authority)
        implicit.webSocketFactory(URI("wss://127.0.0.1:443/r"))
    }

    @Test fun invalidCertificateRequestsCannotBecomeOrdinaryPairings() {
        val pinned = "$link&relayCertSha256=$hash"
        for (invalid in listOf(
            "$link&relayCertSha256", "$link&relayCertSha256=", pinned.dropLast(1), pinned + "0",
            pinned.replace(hash, hash.uppercase()), pinned.replace(hash, "g".repeat(64)),
            "$pinned&relayCertSha256=$hash", "$pinned&relayCert%53ha256=$hash",
            "$pinned&u=https://elsewhere", "$pinned&k=another", "$pinned&e2e=0",
            pinned.replace("https", "http"), pinned.replace("e2e=1", "e2e=0"),
            pinned.replace("&e2e=1", ""), pinned.replace("secret", ""),
            pinned.replace("127.0.0.1", ""), pinned.replace("127.0.0.1", "user@127.0.0.1"),
            pinned.replace("127.0.0.1", "ReLaY.alma.now."), pinned.replace("127.0.0.1", "alma-relay.yetoneful.workers.dev"),
            pinned.replace("8443", "0"), pinned.replace("8443", "65536"),
            pinned.replace("%2Fr", "%2Fr%3Fother"), pinned.replace("%2Fr", "%2Fr%23other"),
        )) assertNull(invalid, PairingLink.parse(invalid))
    }
}
