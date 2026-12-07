package com.doublesymmetry.kotlinaudio.players

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import coil.disk.DiskCache
import com.doublesymmetry.kotlinaudio.models.AudioItemOptions
import com.doublesymmetry.kotlinaudio.models.DefaultAudioItem
import com.google.android.exoplayer2.C
import com.google.android.exoplayer2.Player
import com.google.android.exoplayer2.ext.okhttp.OkHttpDataSource
import com.google.android.exoplayer2.upstream.DataSource
import com.google.android.exoplayer2.upstream.DataSourceUtil
import com.google.android.exoplayer2.upstream.DataSpec
import com.google.android.exoplayer2.upstream.DefaultHttpDataSource
import com.google.android.exoplayer2.upstream.HttpDataSource
import expo.modules.astraaudioroute.RemotePlaybackBridge
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RetainedOriginalDataSourceTest {
    private val directory = File(InstrumentationRegistry.getInstrumentation().targetContext.cacheDir, UUID.randomUUID().toString())
    private val disk = DiskCache.Builder().directory(directory).maxSizeBytes(1024 * 1024).build()
    private val bytes = ByteArray(20) { it.toByte() }
    private val full = DataSpec.Builder().setUri("https://music.invalid/stream").setKey("song").build()
    private val length = mapOf("Content-Length" to listOf("20"))

    @After fun cleanUp() {
        disk.clear()
        directory.deleteRecursively()
    }

    private inner class Response(
        val status: Int = 200,
        val headers: Map<String, List<String>> = length,
        val reportedLength: Long = bytes.size.toLong(),
        val body: ByteArray = bytes,
        val beforeRead: (Int) -> Unit = {},
        val onClose: () -> Unit = {},
    ) : HttpDataSource by DefaultHttpDataSource.Factory().createDataSource() {
        var opens = 0
        private var cursor = 0
        override fun open(dataSpec: DataSpec): Long {
            opens++
            cursor = dataSpec.position.toInt()
            return reportedLength
        }
        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            beforeRead(cursor)
            if (cursor == body.size) return C.RESULT_END_OF_INPUT
            val count = minOf(length, body.size - cursor)
            body.copyInto(buffer, offset, cursor, cursor + count)
            cursor += count
            return count
        }
        override fun getResponseCode() = status
        override fun getResponseHeaders() = headers
        override fun close() = onClose()
    }

    private fun open(response: Response, spec: DataSpec = full): DataSource =
        RetainedOriginalDataSource({ disk }) { response }.also { it.open(spec) }

    private fun readAndClose(source: DataSource): ByteArray = try {
        DataSourceUtil.readToEnd(source)
    } finally {
        source.close()
    }

    @Test fun completeResponsesServeExactBytesAndRangesWithoutOpeningHttp() {
        for (response in listOf(Response(), Response(206, mapOf("Content-Range" to listOf("bytes 0-19/20"))))) {
            assertArrayEquals(bytes, readAndClose(open(response)))
            assertArrayEquals(bytes, readAndClose(open(response)))
            assertArrayEquals(bytes.copyOfRange(8, 13), readAndClose(open(response, full.subrange(8, 5))))
            assertEquals(1, response.opens)
            disk.remove("song")
        }
    }

    @Test fun reopeningRetainedSubsonicAudioChecksTheQueuedAccountBeforeDecoding() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val context = instrumentation.targetContext
        val opus = instrumentation.context.assets.open("signal.opus").use { it.readBytes() }
        val key = UUID.randomUUID().toString()
        val response = Response(headers = mapOf("Content-Length" to listOf(opus.size.toString())),
            reportedLength = opus.size.toLong(), body = opus)
        val retained = RetainedOriginalDataSource(context, object : HttpDataSource.Factory by DefaultHttpDataSource.Factory() {
            override fun createDataSource() = response
        })
        val spec = full.buildUpon().setKey(key).build()
        repeat(2) {
            retained.open(spec)
            assertArrayEquals(opus, readAndClose(retained))
        }
        assertEquals(1, response.opens)

        val completed = CountDownLatch(1)
        val item = DefaultAudioItem("subsonic://7/track/disc%2Fone?generation=12",
            options = AudioItemOptions(retainedAudioKey = key))
        val requests = mutableListOf<Map<String, Any?>>()
        val previousListener = RemotePlaybackBridge.notifyRequest
        RemotePlaybackBridge.notifyRequest = { event ->
            requests.add(event)
            RemotePlaybackBridge.finish(event["id"] as String, null, null, null, "Subsonic source changed.")
        }
        lateinit var player: QueuedAudioPlayer
        try {
            instrumentation.runOnMainSync {
                player = QueuedAudioPlayer(context)
                player.volume = 0f
                player.automaticallyUpdateNotificationMetadata = false
                player.nativePlaybackObserver = { native ->
                    if (native.playerError != null || native.playbackState == Player.STATE_READY) completed.countDown()
                }
                player.add(item, playWhenReady = true)
            }
            assertTrue("Waiting for the queued open", completed.await(5, TimeUnit.SECONDS))
            instrumentation.runOnMainSync {
                assertEquals("subsonic-access", player.playbackError?.code)
                assertEquals("Subsonic source changed.", player.playbackError?.message)
            }
            val request = requests.single()
            assertEquals("subsonic", request["provider"])
            assertEquals(7, request["sourceId"])
            assertEquals("disc/one", request["trackId"])
            assertEquals(12.0, request["generation"])
        } finally {
            instrumentation.runOnMainSync { player.destroy() }
            RemotePlaybackBridge.notifyRequest = previousListener
        }
    }

    @Test fun readersHaveIndependentOffsetsAndOnlyTheLastCloseAbandonsAnIncompleteResponse() {
        val network = Response()
        val first = open(network)
        try {
            val prefix = ByteArray(5)
            assertEquals(5, first.read(prefix, 0, 5))
            val range = full.withUri(android.net.Uri.parse("https://music.invalid/new-signature")).subrange(2, 9)
            assertArrayEquals(bytes.copyOfRange(2, 11), readAndClose(open(network, range)))
            assertEquals(1, network.opens)
            assertNull(disk["song"])
            assertEquals(5, first.read(prefix, 0, 5))
            assertArrayEquals(bytes.copyOfRange(5, 10), prefix)
        } finally {
            first.close()
        }
        assertNull(disk["song"])
        assertArrayEquals(bytes, readAndClose(open(network)))
        assertEquals(2, network.opens)
    }

    @Test fun closingEitherBlockedReaderLetsTheOtherFinishTheSameTransfer() {
        for (cancelOpener in listOf(true, false)) {
            val reading = CountDownLatch(1)
            val release = CountDownLatch(1)
            val network = Response(beforeRead = { position ->
                if (position >= 5) {
                    reading.countDown()
                    check(release.await(5, TimeUnit.SECONDS))
                }
            })
            val first = open(network)
            val second = open(network)
            val cancelled = if (cancelOpener) first else second
            val survivor = if (cancelOpener) second else first
            val executor = Executors.newSingleThreadExecutor()
            try {
                assertEquals(5, cancelled.read(ByteArray(5), 0, 5))
                val waiting = executor.submit<Int> { cancelled.read(ByteArray(1), 0, 1) }
                assertTrue(reading.await(3, TimeUnit.SECONDS))
                cancelled.close()
                assertTrue(assertThrows(ExecutionException::class.java) {
                    waiting.get(2, TimeUnit.SECONDS)
                }.cause is java.io.InterruptedIOException)
                assertNull(disk["song"])
                release.countDown()
                assertArrayEquals(bytes, readAndClose(survivor))
                assertArrayEquals(bytes, readAndClose(open(network)))
                assertEquals(1, network.opens)
            } finally {
                release.countDown()
                first.close()
                second.close()
                executor.shutdownNow()
                disk.remove("song")
            }
        }
    }

    @Test fun aTruncatedProducerFailsAllReadersAndAFreshOpenCanReplaceIt() {
        val short = Response(body = bytes.copyOf(10))
        val one = open(short)
        val two = open(short)
        for (source in listOf(one, two)) {
            assertThrows(EOFException::class.java) { readAndClose(source) }
        }
        assertEquals(1, short.opens)
        assertNull(disk["song"])
        val replacement = Response(body = bytes.reversedArray())
        assertArrayEquals(bytes.reversedArray(), readAndClose(open(replacement)))
        assertArrayEquals(bytes.reversedArray(), readAndClose(open(replacement)))
        assertEquals(1, replacement.opens)
    }

    @Test fun abandonedReadCannotPublishOverItsReplacement() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val closed = CountDownLatch(1)
        val network = Response(beforeRead = {
            entered.countDown()
            // A socket read may outlive the player that cancelled it.
            while (release.count != 0L) {
                try { release.await(5, TimeUnit.SECONDS) } catch (_: InterruptedException) {}
            }
        }, onClose = { closed.countDown() })
        val source = open(network)
        val executor = Executors.newSingleThreadExecutor()
        try {
            val blocked = executor.submit<Int> { source.read(ByteArray(20), 0, 20) }
            assertTrue(entered.await(3, TimeUnit.SECONDS))
            source.close()
            assertTrue(assertThrows(ExecutionException::class.java) {
                blocked.get(2, TimeUnit.SECONDS)
            }.cause is java.io.InterruptedIOException)
            assertNull(disk["song"])
            val replacement = Response(body = bytes.reversedArray())
            assertArrayEquals(replacement.body, readAndClose(open(replacement)))
            release.countDown()
            assertTrue(closed.await(3, TimeUnit.SECONDS))
            assertArrayEquals(replacement.body, readAndClose(open(replacement)))
            assertEquals(1, replacement.opens)
        } finally {
            release.countDown()
            source.close()
            executor.shutdownNow()
        }
    }

    @Test fun bothProviderTransportsServeOverlappingReadersWithOneHttpGet() {
        val audio = InstrumentationRegistry.getInstrumentation().context.assets.open("signal.opus").use { it.readBytes() }
        val providers = listOf(DefaultHttpDataSource.Factory(), OkHttpDataSource.Factory(OkHttpClient()))
        for (http in providers) {
            MockWebServer().use { server ->
                repeat(2) { server.enqueue(MockResponse().setBody(Buffer().write(audio))) }
                val spec = full.withUri(android.net.Uri.parse(server.url("/audio?signature=first").toString()))
                fun source() = RetainedOriginalDataSource({ disk }, http::createDataSource)
                val first = source()
                val second = source()
                try {
                    assertEquals(audio.size.toLong(), first.open(spec))
                    assertArrayEquals(audio.copyOfRange(0, 128), DataSourceUtil.readExactly(first, 128))
                    val newUrl = android.net.Uri.parse(server.url("/audio?signature=second").toString())
                    assertEquals(audio.size - 80L, second.open(spec.withUri(newUrl).subrange(80)))
                    assertArrayEquals(audio.copyOfRange(80, 128), DataSourceUtil.readExactly(second, 48))
                    first.close()
                    assertNull(disk["song"])
                    assertArrayEquals(audio.copyOfRange(128, audio.size), readAndClose(second))
                    val replay = source().also { it.open(spec) }
                    assertArrayEquals(audio, readAndClose(replay))
                    assertEquals(1, server.requestCount)
                    assertEquals("/audio?signature=first", server.takeRequest(1, TimeUnit.SECONDS)?.path)
                } finally {
                    first.close()
                    second.close()
                    disk.remove("song")
                }
            }
        }
    }

    @Test fun reopeningTheOriginalDataSourceCannotReuseTheSurvivorsHttpConnection() {
        val first = Response()
        val other = Response(body = bytes.reversedArray())
        val responses = ArrayDeque(listOf(first, other))
        val opener = RetainedOriginalDataSource({ disk }) { responses.removeFirst() }
        opener.open(full)
        val survivor = open(first, full.subrange(6))
        opener.close()
        opener.open(full.buildUpon().setKey("other-account").build())
        assertArrayEquals(bytes.reversedArray(), readAndClose(opener))
        assertArrayEquals(bytes.copyOfRange(6, bytes.size), readAndClose(survivor))
        assertArrayEquals(bytes, readAndClose(open(first)))
        assertEquals(1, first.opens)
        assertEquals(1, other.opens)
    }

    @Test fun unknownLengthsAndPartialRangesStayStreamOnly() {
        val responses = listOf(
            Response(reportedLength = C.LENGTH_UNSET.toLong(), headers = emptyMap()),
            Response(206, length + ("Content-Range" to listOf("bytes 0-19/40"))),
            Response(206, length + ("Content-Range" to listOf("bytes 20-39/40"))),
            Response(206, mapOf("Content-Range" to listOf("bytes 0-19/20"), "Content-Length" to listOf("20", "19"))),
            Response(headers = length + ("Content-Range" to listOf("bytes 0-19/20", "bytes 20-39/40"))),
            Response(headers = mapOf("Content-Length" to listOf("18"))),
            Response(headers = length + ("Content-Encoding" to listOf("gzip"))),
            Response(headers = length + ("Content-Type" to listOf("application/xml"))),
        )
        for (response in responses) {
            assertArrayEquals(response.body, readAndClose(open(response)))
            assertNull(disk["song"])
        }
        readAndClose(open(Response(), full.subrange(10)))
        assertNull(disk["song"])
    }

    @Test fun aDamagedSnapshotOrAnUnavailableStoreFallsBackToStreaming() {
        val network = Response()
        readAndClose(open(network))
        disk["song"]!!.use { it.data.toFile().writeBytes(bytes.copyOf(8)) }
        assertArrayEquals(bytes, readAndClose(open(network)))
        assertEquals(2, network.opens)
        disk["song"]!!.use { it.metadata.toFile().writeBytes(byteArrayOf(42)) }
        assertArrayEquals(bytes, readAndClose(open(network)))
        assertEquals(3, network.opens)
        assertArrayEquals(bytes, readAndClose(RetainedOriginalDataSource({ throw IOException("disk unavailable") }) { network }.also { it.open(full) }))
        assertEquals(4, network.opens)
    }
}
