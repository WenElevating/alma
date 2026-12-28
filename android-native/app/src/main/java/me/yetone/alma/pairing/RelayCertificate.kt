package me.yetone.alma.pairing

import me.yetone.alma.relay.RelayCrypto
import okhttp3.Call
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.internal.tls.OkHostnameVerifier
import java.net.URI
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509TrustManager

/** One pairing's approved leaf, never a CA or a process-wide trust exception. */
internal class RelayCertificate(origin: URI, private val sha256: String) {
    init {
        require(sha256.matches(Regex("[0-9a-f]{64}")))
        require(origin.scheme.equals("https", ignoreCase = true) && !origin.host.isNullOrBlank())
        require(origin.rawUserInfo == null && origin.rawQuery == null && origin.rawFragment == null)
        require(!origin.rawAuthority.endsWith(":") && (origin.port == -1 || origin.port in 1..65535))
        // Alma's hosted relays always use the system trust store.
        require(origin.host.trimEnd('.').lowercase() !in setOf("relay.alma.now", "alma-relay.yetoneful.workers.dev"))
    }

    private val endpoint = origin.toString().toHttpUrl()
    val authority = if (':' in endpoint.host) "[${endpoint.host}]:${endpoint.port}" else "${endpoint.host}:${endpoint.port}"

    private val trust = object : X509TrustManager {
        override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
            val leaf = chain.firstOrNull() ?: throw CertificateException("Missing relay certificate")
            leaf.checkValidity()
            val usage = leaf.extendedKeyUsage
            // id-kp-serverAuth or anyExtendedKeyUsage (RFC 5280 §4.2.1.12).
            if (usage != null && "1.3.6.1.5.5.7.3.1" !in usage && "2.5.29.37.0" !in usage) {
                throw CertificateException("Relay certificate cannot authenticate a TLS server")
            }
            // Java-WebSocket has no OkHttp hostname check. Check SANs here for
            // both transports, including when Android uses a custom trust manager.
            if (!OkHostnameVerifier.verify(endpoint.host, leaf)) throw CertificateException("Relay certificate does not match $authority")
            val fingerprint = RelayCrypto.sha256(leaf.encoded).joinToString("") { "%02x".format(it) }
            if (fingerprint != sha256) throw CertificateException("Relay certificate changed for $authority. Verify it and pair again.")
        }

        override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) =
            throw CertificateException("Relay trust is server-only")

        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    private fun newFactory(): SSLSocketFactory = SSLContext.getInstance("TLS").apply {
        init(null, arrayOf(trust), null)
    }.socketFactory

    fun covers(origin: URI): Boolean {
        val target = origin.toString().toHttpUrlOrNull() ?: return false
        return target.host.trimEnd('.') == endpoint.host.trimEnd('.') && target.port == endpoint.port
    }

    fun webSocketFactory(url: URI): SSLSocketFactory {
        require(url.scheme == "wss" && url.rawUserInfo == null)
        val target = url.toString().replaceFirst("wss:", "https:").toHttpUrl()
        require(target.host == endpoint.host && target.port == endpoint.port)
        return newFactory()
    }

    fun presenceCall(base: OkHttpClient, request: Request): Call {
        val target = request.url
        require(target.isHttps && target.host == endpoint.host && target.port == endpoint.port)
        return base.newBuilder()
            .followRedirects(false)
            .sslSocketFactory(newFactory(), trust)
            .build().newCall(request)
    }
}
