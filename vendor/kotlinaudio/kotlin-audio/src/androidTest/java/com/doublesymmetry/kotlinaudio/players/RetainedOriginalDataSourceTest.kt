package com.doublesymmetry.kotlinaudio.players

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import coil.disk.DiskCache
import com.doublesymmetry.kotlinaudio.models.AudioItemOptions
import com.doublesymmetry.kotlinaudio.models.DefaultAudioItem
import com.google.android.exoplayer2.C
import com.google.android.exoplayer2.Player
import com.google.android.exoplayer2.upstream.DataSource
import com.google.android.exoplayer2.upstream.DataSpec
import com.google.android.exoplayer2.upstream.DefaultHttpDataSource
import com.google.android.exoplayer2.upstream.HttpDataSource
import expo.modules.astraaudioroute.RemotePlaybackBridge
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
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
    ) : HttpDataSource by DefaultHttpDataSource.Factory().createDataSource() {
        var opens = 0
        private var cursor = 0
        override fun open(dataSpec: DataSpec): Long {
            opens++
            cursor = dataSpec.position.toInt()
            return reportedLength
        }
        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (cursor == body.size) return C.RESULT_END_OF_INPUT
            val count = minOf(length, body.size - cursor)
            body.copyInto(buffer, offset, cursor, cursor + count)
            cursor += count
            return count
        }
        override fun getResponseCode() = status
        override fun getResponseHeaders() = headers
        override fun close() {}
    }

    private fun open(response: Response, spec: DataSpec = full): DataSource =
        RetainedOriginalDataSource({ disk }, response).also { it.open(spec) }

    private fun readAndClose(source: DataSource): ByteArray {
        val result = ByteArrayOutputStream()
        val buffer = ByteArray(7)
        try {
            while (true) {
                val n = source.read(buffer, 0, buffer.size)
                if (n == C.RESULT_END_OF_INPUT) return result.toByteArray()
                result.write(buffer, 0, n)
            }
        } finally {
            source.close()
        }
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
        val retained = RetainedOriginalDataSource(context, response)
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

    @Test fun partialEditorIsInvisibleAndAbandonedReadsNeverPublish() {
        val network = Response()
        val first = open(network)
        try {
            assertEquals(5, first.read(ByteArray(5), 0, 5))
            assertNull(disk["song"])
            assertArrayEquals(bytes, readAndClose(open(network)))
            assertEquals(2, network.opens)
            assertNull(disk["song"])
        } finally {
            first.close()
        }
        assertNull(disk["song"])
        assertArrayEquals(bytes, readAndClose(open(network)))
        assertNotNull(disk["song"]?.use { it.data })
    }

    @Test fun truncatedBodiesUnknownLengthsAndPartialRangesStayStreamOnly() {
        val responses = listOf(
            Response(body = bytes.copyOf(10)),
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
        assertArrayEquals(bytes, readAndClose(RetainedOriginalDataSource({ throw IOException("disk unavailable") }, network).also { it.open(full) }))
        assertEquals(4, network.opens)
    }
}
