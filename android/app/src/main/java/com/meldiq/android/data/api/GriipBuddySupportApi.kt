package com.meldiq.android.data.api

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.UUID

private const val SUPPORT_PATH = "/v2/griipbuddy-support/markets"
private val marketPattern = Regex("[a-z][a-z0-9]*(?:-[a-z0-9]+)*")

@Serializable
internal data class SupportMarkets(
    val markets: List<String>,
    val agentId: String,
    val marketCapabilities: Map<String, SupportCapabilities> = emptyMap(),
) {
    fun canReply(market: String): Boolean = market in markets && marketCapabilities[market]?.reply != false
}

@Serializable
internal data class SupportCapabilities(val reply: Boolean = false)

@Serializable
internal data class SupportCustomer(val displayName: String)

@Serializable
internal data class SupportCase(
    val id: String,
    val marketId: String,
    val status: String,
    val customer: SupportCustomer? = null,
    val assigneeId: String? = null,
    val assigneeName: String? = null,
    val preview: String? = null,
    val unread: Boolean = false,
    val needsReply: Boolean = false,
    val before: Int? = null,
    val messages: List<SupportMessage> = emptyList(),
)

@Serializable
internal data class SupportAttachment(val name: String)

@Serializable
internal data class SupportMessage(
    val id: String,
    val sequence: Int,
    val role: String,
    val visibility: String,
    val text: String,
    val authorName: String? = null,
    val attachment: SupportAttachment? = null,
) {
    val staffReplyName: String?
        get() = authorName?.trim()?.takeIf { role == "AGENT" && visibility == "PUBLIC" && it.isNotEmpty() }
}

@Serializable
internal data class SupportReply(val eventId: String, val text: String, val action: String = "reply") {
    companion object {
        fun new(text: String) = SupportReply(UUID.randomUUID().toString(), text.trim())
    }
}

@Serializable
private data class SupportCases(val cases: List<SupportCase>)

@Serializable
private data class SupportDetail(@SerialName("case") val item: SupportCase)

@Serializable
private data class SupportRead(val messageId: String)

@Serializable
private data class SupportReadResult(val through: Int)

/** Uses the existing signed-in profile's session. Customer chat is served by a separate API. */
internal class GriipBuddySupportApi(
    private val api: ApiClient,
    private val viewer: String,
    private val activeUser: () -> String?,
) {
    private val server = api.serverAddress()

    private fun checkProfile() {
        if (activeUser() != viewer || api.serverAddress() != server) {
            throw CancellationException("Support profile changed")
        }
    }

    suspend fun markets(): SupportMarkets = get<SupportMarkets>(SUPPORT_PATH).also {
        require(it.agentId == viewer && it.markets.all { market -> market.length <= 32 && marketPattern.matches(market) })
    }

    suspend fun cases(market: String): List<SupportCase> = get<SupportCases>(casesPath(market)).cases.also { cases ->
        require(cases.all { it.marketId == market })
    }

    suspend fun detail(market: String, id: String, before: Int? = null): SupportCase {
        val query = if (before == null) "" else "?before=$before"
        return get<SupportDetail>(casePath(market, id) + query).item.also { validateCase(it, market, id) }
    }

    suspend fun reply(market: String, id: String, reply: SupportReply): SupportCase {
        val body = encodeBody(SupportReply.serializer(), reply)
        val detail = request<SupportDetail>("POST", casePath(market, id) + "/actions", body)
        return detail.item.also { validateCase(it, market, id) }
    }

    suspend fun markRead(market: String, id: String, messageId: String) {
        val body = encodeBody(SupportRead.serializer(), SupportRead(messageId))
        request<SupportReadResult>("POST", casePath(market, id) + "/read", body)
    }

    private suspend inline fun <reified T> get(path: String): T = request("GET", path, null)

    private suspend inline fun <reified T> request(method: String, path: String, body: String?): T {
        checkProfile()
        return api.request(method, path, body, kotlinx.serialization.serializer<T>()).also { checkProfile() }
    }

    private fun casesPath(market: String): String {
        require(market.length <= 32 && marketPattern.matches(market))
        return "$SUPPORT_PATH/$market/cases"
    }

    private fun casePath(market: String, id: String): String {
        require(UUID.fromString(id).toString() == id.lowercase())
        return "${casesPath(market)}/$id"
    }

    private fun validateCase(item: SupportCase, market: String, id: String) {
        require(item.id == id && item.marketId == market)
    }
}
