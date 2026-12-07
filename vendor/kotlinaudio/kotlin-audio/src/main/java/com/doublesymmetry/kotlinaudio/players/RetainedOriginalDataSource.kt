package com.doublesymmetry.kotlinaudio.players

import android.content.Context
import android.net.Uri
import coil.disk.DiskCache
import com.google.android.exoplayer2.C
import com.google.android.exoplayer2.upstream.DataSource
import com.google.android.exoplayer2.upstream.DataSpec
import com.google.android.exoplayer2.upstream.FileDataSource
import com.google.android.exoplayer2.upstream.HttpDataSource
import com.google.android.exoplayer2.upstream.TransferListener
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream

/** A snapshot stays readable during eviction. An interrupted editor never becomes a snapshot. */
internal class RetainedOriginalDataSource(
    private val store: () -> DiskCache,
    private val network: HttpDataSource,
) : DataSource {
    constructor(context: Context, network: HttpDataSource) : this({ cache(context.applicationContext) }, network)

    companion object {
        private var sharedCache: DiskCache? = null
        @Synchronized private fun cache(context: Context): DiskCache = sharedCache ?: DiskCache.Builder()
            .directory(File(context.cacheDir, "retained-originals"))
            .build().also { sharedCache = it }

        fun factory(context: Context, http: HttpDataSource.Factory): DataSource.Factory {
            return DataSource.Factory { RetainedOriginalDataSource(context, http.createDataSource()) }
        }
    }

    private val local = FileDataSource()
    private var source: DataSource = network
    private var snapshot: DiskCache.Snapshot? = null
    private var editor: DiskCache.Editor? = null
    private var out: OutputStream? = null
    private var expected = 0L
    private var written = 0L

    override fun addTransferListener(listener: TransferListener) {
        network.addTransferListener(listener)
        local.addTransferListener(listener)
    }

    override fun getUri(): Uri? = source.uri
    override fun getResponseHeaders(): Map<String, List<String>> = source.responseHeaders

    override fun open(spec: DataSpec): Long {
        val key = spec.key ?: run {
            source = network
            return network.open(spec)
        }
        val disk = try { store() } catch (_: IOException) { null }
        if (disk != null) {
            openSnapshot(disk, key, spec)?.let { return it }
        }
        source = network
        val length = network.open(spec)
        if (disk != null && length in 1..disk.maxSize && isCompleteResponse(spec, length)) {
            try {
                editor = disk.edit(key)
                out = editor?.data?.toFile()?.outputStream()?.buffered()
                expected = length
                written = 0
            } catch (_: IOException) {
                discardWrite()
            }
        }
        return length
    }

    private fun openSnapshot(disk: DiskCache, key: String, spec: DataSpec): Long? {
        try {
            val entry = disk[key] ?: return null
            snapshot = entry
            val data = entry.data.toFile()
            val size = data.length()
            val metadata = entry.metadata.toFile()
            if (size > 0 && metadata.length() == Long.SIZE_BYTES.toLong() &&
                DataInputStream(metadata.inputStream()).use { it.readLong() } == size) {
                source = local
                return local.open(spec.withUri(Uri.fromFile(data)))
            }
        } catch (_: IOException) {
            try { local.close() } catch (_: IOException) {}
        }
        releaseSnapshot()
        return null
    }

    private fun isCompleteResponse(spec: DataSpec, length: Long): Boolean {
        if (spec.position != 0L || spec.length != C.LENGTH_UNSET.toLong() || spec.httpMethod != DataSpec.HTTP_METHOD_GET) return false
        val headers = network.responseHeaders
        fun header(name: String) = headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value?.joinToString(",")
        val encoding = header("Content-Encoding")
        if (encoding != null && !encoding.equals("identity", ignoreCase = true)) return false
        val type = header("Content-Type").orEmpty().lowercase()
        if (type.startsWith("text/") || "json" in type || "xml" in type) return false
        val range = header("Content-Range")
        val contentLength = header("Content-Length")
        return when (network.responseCode) {
            200 -> range == null && contentLength?.toLongOrNull() == length
            206 -> range.equals("bytes 0-${length - 1}/$length", ignoreCase = true) &&
                (contentLength == null || contentLength.toLongOrNull() == length)
            else -> false
        }
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        val count = source.read(buffer, offset, length)
        val sink = out ?: return count
        if (count == C.RESULT_END_OF_INPUT || written + count > expected) {
            discardWrite()
        } else {
            try {
                sink.write(buffer, offset, count)
                written += count
                if (written == expected) {
                    sink.close()
                    out = null
                    val entry = checkNotNull(editor)
                    DataOutputStream(entry.metadata.toFile().outputStream()).use { it.writeLong(expected) }
                    entry.commit()
                    editor = null
                }
            } catch (_: IOException) {
                discardWrite()
            }
        }
        return count
    }

    private fun discardWrite() {
        try { out?.close() } catch (_: IOException) {}
        out = null
        try { editor?.abort() } catch (_: IOException) {}
        editor = null
    }

    private fun releaseSnapshot() {
        try { snapshot?.close() } catch (_: IOException) {}
        snapshot = null
    }

    override fun close() {
        try {
            source.close()
        } finally {
            discardWrite()
            releaseSnapshot()
        }
    }
}
