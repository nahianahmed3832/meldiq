package com.meldiq.android.data.api

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class GriipBuddySupportApiTest {
    @Test
    fun staffCanOpenAndReplyWithTheNamesReturnedByThePrivateApi() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(json("""{"markets":["bd"],"agentId":"staff-fixture","marketCapabilities":{"bd":{"reply":true}}}"""))
            server.enqueue(json("""{"cases":[{"id":"$CASE_ID","marketId":"bd","status":"OPEN"}]}"""))
            server.enqueue(json(detail()))
            server.enqueue(json(detail()))
            server.enqueue(json(detail()))
            val api = client(server)

            assertTrue(api.markets().canReply("bd"))
            assertEquals(CASE_ID, api.cases("bd").single().id)
            val messages = api.detail("bd", CASE_ID).messages
            assertEquals("Staff One", messages[0].staffReplyName)
            assertEquals("Staff Two", messages[1].staffReplyName)
            assertNull(messages[2].staffReplyName)
            assertNull(messages[3].staffReplyName)
            assertNull(messages[4].staffReplyName)

            val reply = SupportReply.new("  Hello from Android  ")
            assertEquals(CASE_ID, api.reply("bd", CASE_ID, reply).id)
            api.reply("bd", CASE_ID, reply)

            assertEquals("Bearer fixture-session", server.takeRequest().getHeader("Authorization"))
            assertEquals("/v2/griipbuddy-support/markets/bd/cases", server.takeRequest().path)
            assertEquals("/v2/griipbuddy-support/markets/bd/cases/$CASE_ID", server.takeRequest().path)
            repeat(2) {
                val outgoing = server.takeRequest()
                assertEquals("Bearer fixture-session", outgoing.getHeader("Authorization"))
                assertEquals("/v2/griipbuddy-support/markets/bd/cases/$CASE_ID/actions", outgoing.path)
                val body = GriipJson.parseToJsonElement(outgoing.body.readUtf8()).jsonObject
                assertEquals(setOf("action", "eventId", "text"), body.keys)
                assertEquals(reply.eventId, body.getValue("eventId").jsonPrimitive.content)
                assertEquals("Hello from Android", body.getValue("text").jsonPrimitive.content)
            }
        }
    }

    @Test
    fun noGrantAndProfileSwitchFailClosed() = runBlocking {
        MockWebServer().use { server ->
            server.enqueue(json("""{"markets":[],"agentId":"staff-fixture"}"""))
            var active: String? = "staff-fixture"
            val api = client(server) { active }
            assertFalse(api.markets().canReply("bd"))
            active = "different-profile"
            val outcome = runCatching { api.reply("bd", CASE_ID, SupportReply.new("Fixture")) }
            assertTrue(outcome.exceptionOrNull() is CancellationException)
            assertEquals(1, server.requestCount)
        }
    }

    @Test
    fun olderMarketGrantsAllowTextUnlessTheServerExplicitlyDeniesIt() {
        assertTrue(SupportMarkets(listOf("bd"), "staff-fixture").canReply("bd"))
        assertFalse(SupportMarkets(listOf("bd"), "staff-fixture", mapOf("bd" to SupportCapabilities(false))).canReply("bd"))
    }

    private fun client(server: MockWebServer, activeUser: () -> String? = { "staff-fixture" }) = GriipBuddySupportApi(
        ApiClient({ server.url("/").toString() }, { "fixture-session" }, { false }), "staff-fixture", activeUser,
    )

    private fun json(body: String) = MockResponse().setHeader("Content-Type", "application/json").setBody(body)

    private fun detail() = """
        {"case":{"id":"$CASE_ID","marketId":"bd","status":"OPEN","messages":[
          {"id":"named","sequence":1,"role":"AGENT","visibility":"PUBLIC","text":"Hello","authorName":"Staff One"},
          {"id":"second","sequence":2,"role":"AGENT","visibility":"PUBLIC","text":"How can I help?","authorName":"Staff Two"},
          {"id":"legacy","sequence":3,"role":"AGENT","visibility":"PUBLIC","text":"Earlier message"},
          {"id":"note","sequence":4,"role":"AGENT","visibility":"INTERNAL","text":"Note","authorName":"Ignore note name"},
          {"id":"customer","sequence":5,"role":"CUSTOMER","visibility":"PUBLIC","text":"Thanks","authorName":"Ignore customer name"}
        ]}}
    """.trimIndent()

    private companion object {
        const val CASE_ID = "776d6c32-c6b0-4851-8a76-086ddaca9755"
    }
}
