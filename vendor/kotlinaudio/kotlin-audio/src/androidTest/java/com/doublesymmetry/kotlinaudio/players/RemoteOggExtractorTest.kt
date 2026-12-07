package com.doublesymmetry.kotlinaudio.players

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.google.android.exoplayer2.C
import com.google.android.exoplayer2.extractor.DefaultExtractorInput
import com.google.android.exoplayer2.extractor.DummyTrackOutput
import com.google.android.exoplayer2.extractor.Extractor
import com.google.android.exoplayer2.extractor.ExtractorOutput
import com.google.android.exoplayer2.extractor.PositionHolder
import com.google.android.exoplayer2.extractor.SeekMap
import com.google.android.exoplayer2.extractor.TrackOutput
import com.google.android.exoplayer2.extractor.ogg.OggExtractor
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RemoteOggExtractorTest {
    private val bytes = InstrumentationRegistry.getInstrumentation().context.assets.open("signal.opus").use { it.readBytes() }
    private var available = bytes.size - 1024
    private var advertisedLength = bytes.size.toLong()
    private var lastSampleUs = -1L
    private lateinit var map: SeekMap
    private val reader = RemoteOggExtractor(OggExtractor())
    private val position = PositionHolder()

    private fun open(offset: Long): DefaultExtractorInput {
        var cursor = offset.toInt()
        return DefaultExtractorInput({ target, start, length ->
            if (cursor == bytes.size) C.RESULT_END_OF_INPUT else {
                check(cursor < available) { "Extractor waited for the withheld tail" }
                val count = minOf(length, available - cursor)
                bytes.copyInto(target, start, cursor, cursor + count)
                cursor += count
                count
            }
        }, offset, advertisedLength)
    }

    private var input = open(0)

    private fun start() {
        assertTrue(reader.sniff(input))
        input.resetPeekPosition()
        reader.init(object : ExtractorOutput {
            override fun track(id: Int, type: Int) = object : TrackOutput by DummyTrackOutput() {
                override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, cryptoData: TrackOutput.CryptoData?) {
                    lastSampleUs = timeUs
                }
            }
            override fun endTracks() {}
            override fun seekMap(seekMap: SeekMap) { map = seekMap }
        })
        repeat(10) {
            assertEquals(Extractor.RESULT_CONTINUE, reader.read(input, position))
            if (lastSampleUs >= 0) return
        }
        fail("No sample produced from the prefix")
    }

    private fun seek(timeUs: Long) {
        val point = map.getSeekPoints(timeUs).first
        assertEquals(timeUs, point.timeUs)
        reader.seek(point.position, timeUs)
        input = open(point.position)
    }

    @Test fun prefixPlaysAndASupersedingSeekUsesTheRealOggMap() {
        start()
        assertTrue(map.isSeekable)
        assertEquals(0L, map.getSeekPoints(1_100_000).first.position)
        seek(1_100_000)
        assertEquals(Extractor.RESULT_CONTINUE, reader.read(input, position))
        seek(640_000) // Cancel the index probe while its headers are being read.
        available = bytes.size
        lastSampleUs = -1
        repeat(100) {
            when (reader.read(input, position)) {
                Extractor.RESULT_SEEK -> input = open(position.position)
                Extractor.RESULT_END_OF_INPUT -> fail("Seek did not reach its target")
            }
            if (lastSampleUs >= 0) {
                assertTrue("First packet at $lastSampleUs", lastSampleUs in 620_000L..640_000L)
                assertTrue(map.getSeekPoints(640_000).first.position > 0)
                assertTrue(map.durationUs > 1_100_000L)
                return
            }
        }
        fail("No sample after seek")
    }

    @Test fun unknownContentLengthKeepsTheStockStreamingSeekMap() {
        advertisedLength = C.LENGTH_UNSET.toLong()
        input = open(0)
        start()
        assertFalse(map.isSeekable)
    }

    @Test(timeout = 5000) fun uninterruptedPlaybackReadsToTheEndWithoutARangeReopen() {
        start()
        available = bytes.size
        while (true) {
            val previous = lastSampleUs
            when (reader.read(input, position)) {
                Extractor.RESULT_END_OF_INPUT -> break
                Extractor.RESULT_SEEK -> fail("Unexpected range request at ${position.position}")
            }
            assertTrue(lastSampleUs >= previous)
        }
        assertEquals(bytes.size.toLong(), input.position)
        assertTrue(lastSampleUs > 1_100_000)
    }
}
