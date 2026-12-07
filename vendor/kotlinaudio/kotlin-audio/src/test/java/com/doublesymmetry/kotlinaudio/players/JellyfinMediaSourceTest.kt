package com.doublesymmetry.kotlinaudio.players

import expo.modules.astraaudioroute.RemotePlaybackBridge
import expo.modules.astraaudioroute.RemotePlaybackFailure
import okhttp3.HttpUrl
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class JellyfinMediaSourceTest {
    private val server = MockWebServer()
    private val rejectedTokens = mutableListOf<String>()

    @After fun tearDown() = server.shutdown()

    private fun openRange(url: HttpUrl = server.url("/audio")): Int {
        val request = Request.Builder().url(url).header("Range", "bytes=64000-").build()
        val credentials = RemotePlaybackBridge.Request(url.toString(), "expired", "session-expired")
        val call = RemoteMediaSource.jellyfinCall(request, credentials) { rejected ->
            rejectedTokens.add(rejected)
            RemotePlaybackBridge.Request(url.toString(), "renewed", "session-renewed")
        }
        return call.execute().use { it.code }
    }

    @Test fun unauthorizedRangeResumesAtTheSameOffsetWithBothFreshHeaders() {
        server.enqueue(MockResponse().setResponseCode(401))
        server.enqueue(MockResponse().setResponseCode(206))
        assertEquals(206, openRange())
        assertEquals(listOf("expired"), rejectedTokens)
        assertEquals(2, server.requestCount)
        for (token in listOf("expired", "renewed")) {
            val request = server.takeRequest()
            assertEquals("/audio", request.path)
            assertEquals("bytes=64000-", request.getHeader("Range"))
            assertEquals(token, request.getHeader("X-Emby-Token"))
            assertEquals("session-$token", request.getHeader("X-Emby-Authorization"))
        }
    }

    @Test fun secondUnauthorizedResponseIsTerminal() {
        repeat(2) { server.enqueue(MockResponse().setResponseCode(401)) }
        assertThrows(RemotePlaybackFailure::class.java) { openRange() }
        assertEquals(2, server.requestCount)
        assertEquals(listOf("expired"), rejectedTokens)
    }

    @Test fun permissionDeniedIsTerminalOnFirstRequest() {
        server.enqueue(MockResponse().setResponseCode(403))
        assertThrows(RemotePlaybackFailure::class.java) { openRange() }
        assertEquals(1, server.requestCount)
        assertEquals(emptyList<String>(), rejectedTokens)
    }

    @Test fun differentOriginRedirectReceivesOnlyTheRangeAndCannotTriggerSignIn() {
        MockWebServer().use { destination ->
            destination.enqueue(MockResponse().setResponseCode(401))
            server.enqueue(MockResponse().setResponseCode(302).addHeader("Location", destination.url("/public")))
            assertThrows(RemotePlaybackFailure::class.java) { openRange() }
            val forwarded = destination.takeRequest()
            assertEquals("bytes=64000-", forwarded.getHeader("Range"))
            assertNull(forwarded.getHeader("X-Emby-Token"))
            assertNull(forwarded.getHeader("X-Emby-Authorization"))
            assertEquals(emptyList<String>(), rejectedTokens)
        }
    }
}
