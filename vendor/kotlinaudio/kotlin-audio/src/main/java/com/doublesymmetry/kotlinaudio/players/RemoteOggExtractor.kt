package com.doublesymmetry.kotlinaudio.players

import android.net.Uri
import com.google.android.exoplayer2.C
import com.google.android.exoplayer2.Format
import com.google.android.exoplayer2.extractor.DummyTrackOutput
import com.google.android.exoplayer2.extractor.Extractor
import com.google.android.exoplayer2.extractor.ExtractorInput
import com.google.android.exoplayer2.extractor.ExtractorOutput
import com.google.android.exoplayer2.extractor.ExtractorsFactory
import com.google.android.exoplayer2.extractor.PositionHolder
import com.google.android.exoplayer2.extractor.SeekMap
import com.google.android.exoplayer2.extractor.SeekPoint
import com.google.android.exoplayer2.extractor.TrackOutput
import com.google.android.exoplayer2.extractor.ogg.OggExtractor
import com.google.android.exoplayer2.upstream.DataReader
import com.google.android.exoplayer2.util.ParsableByteArray

/** Preserve ExoPlayer's content sniffing and extractor order, including URI and MIME hints. */
internal class RemoteExtractorsFactory(private val defaults: ExtractorsFactory) : ExtractorsFactory {
    override fun createExtractors() = wrap(defaults.createExtractors())

    override fun createExtractors(uri: Uri, responseHeaders: Map<String, List<String>>) =
        wrap(defaults.createExtractors(uri, responseHeaders))

    private fun wrap(extractors: Array<Extractor>): Array<Extractor> = extractors.apply {
        for (index in indices) {
            val extractor = this[index]
            if (extractor is OggExtractor) this[index] = RemoteOggExtractor(extractor)
        }
    }
}

/** Stream the opening packets without Ogg's duration probe. An out-of-buffer seek can then
 * build the stock granule seek map using byte ranges. Buffered seeks are handled by ExoPlayer. */
internal class RemoteOggExtractor(private var reader: OggExtractor) : Extractor {
    private lateinit var output: ExtractorOutput
    private var seekMap: SeekMap? = null
    private var hidingLength = false
    private var pendingSeekUs = C.TIME_UNSET

    private object DeferredSeekMap : SeekMap {
        override fun isSeekable() = true
        override fun getDurationUs() = C.TIME_UNSET
        // The index reader will need the Ogg headers at zero. Retain the requested time.
        override fun getSeekPoints(timeUs: Long) = SeekMap.SeekPoints(SeekPoint(timeUs, 0))
    }

    override fun sniff(input: ExtractorInput) = reader.sniff(input)
    override fun release() = reader.release()

    override fun init(output: ExtractorOutput) {
        this.output = object : ExtractorOutput by output {
            override fun track(id: Int, type: Int): TrackOutput {
                val track = output.track(id, type)
                return if (pendingSeekUs == C.TIME_UNSET) track else IndexProbeOutput(track)
            }

            override fun seekMap(map: SeekMap) {
                val published = if (hidingLength && !map.isSeekable) DeferredSeekMap else map
                seekMap = published
                output.seekMap(published)
            }
        }
        reader.init(this.output)
    }

    // The stock reader emits its first packet in the same call that publishes the index.
    // Forwarding that packet would move the audio clock to zero during an unbuffered seek.
    private inner class IndexProbeOutput(private val track: TrackOutput) : TrackOutput {
        private val discard = DummyTrackOutput()
        private val samples get() = if (pendingSeekUs == C.TIME_UNSET) track else discard
        override fun format(format: Format) = track.format(format)
        override fun sampleData(input: DataReader, length: Int, allowEndOfInput: Boolean, part: Int) =
            samples.sampleData(input, length, allowEndOfInput, part)
        override fun sampleData(data: ParsableByteArray, length: Int, part: Int) =
            samples.sampleData(data, length, part)
        override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, cryptoData: TrackOutput.CryptoData?) =
            samples.sampleMetadata(timeUs, flags, size, offset, cryptoData)
    }

    override fun seek(position: Long, timeUs: Long) {
        if ((position == 0L && timeUs > 0) || pendingSeekUs != C.TIME_UNSET) {
            // A subsequent seek can cancel a partially completed index probe.
            reader.release()
            reader = OggExtractor()
            reader.init(output)
            seekMap = null
            pendingSeekUs = if (timeUs > 0) timeUs else C.TIME_UNSET
        } else {
            reader.seek(position, timeUs)
        }
    }

    override fun read(input: ExtractorInput, seekPosition: PositionHolder): Int {
        hidingLength = seekMap == null && pendingSeekUs == C.TIME_UNSET && input.length != C.LENGTH_UNSET.toLong()
        val result = if (hidingLength) {
            reader.read(object : ExtractorInput by input {
                override fun getLength() = C.LENGTH_UNSET.toLong()
            }, seekPosition)
        } else {
            reader.read(input, seekPosition)
        }
        val map = seekMap
        if (pendingSeekUs != C.TIME_UNSET && map != null) {
            val targetUs = pendingSeekUs
            pendingSeekUs = C.TIME_UNSET
            if (map.isSeekable) {
                val position = map.getSeekPoints(targetUs).first.position
                reader.seek(position, targetUs)
                seekPosition.position = position
                return Extractor.RESULT_SEEK
            }
        }
        return result
    }
}
