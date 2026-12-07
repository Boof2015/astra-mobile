package com.doublesymmetry.kotlinaudio.players

import android.net.Uri
import coil.disk.DiskCache
import com.google.android.exoplayer2.C
import com.google.android.exoplayer2.upstream.DataSourceException
import com.google.android.exoplayer2.upstream.DataSpec
import com.google.android.exoplayer2.upstream.HttpDataSource
import java.io.DataOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
import java.io.RandomAccessFile
import kotlin.concurrent.thread

internal fun DataSpec.requestsWholeOriginal() =
    httpMethod == DataSpec.HTTP_METHOD_GET && position == 0L && length == C.LENGTH_UNSET.toLong()

/** The open HTTP response belongs to this transfer. A decoder can leave or be interrupted
 * without closing another decoder's connection. Only outstanding reads advance the file. */
internal class SharedOriginalTransfer(
    private val disk: DiskCache,
    private val key: String,
    private val spec: DataSpec,
    private val upstream: HttpDataSource,
    private val retire: (SharedOriginalTransfer) -> Unit,
) {
    private val lock = Object()
    private val readers = mutableSetOf<Reader>()
    private var worker: Thread? = null
    private var ready = false
    private var retired = false
    private var length = 0L
    private var available = 0L
    private var failure: IOException? = null
    private var file: RandomAccessFile? = null
    private var editor: DiskCache.Editor? = null
    private var uri: Uri? = null
    private var headers: Map<String, List<String>> = emptyMap()

    // Only the opener can initiate the full response. Other readers may request subranges.
    fun attach(request: DataSpec): Reader? = synchronized(lock) {
        if (retired) null else Reader(request).also { readers.add(it) }
    }

    fun start() = synchronized(lock) {
        worker = thread(name = "Astra Original stream", isDaemon = true) { produce() }
    }

    inner class Reader(val request: DataSpec) {
        var position = request.position
            private set
        internal var wanted = 0L
        internal var direct: HttpDataSource? = null
        private var end = 0L
        private var closed = false
        val resolvedUri get() = synchronized(lock) { uri }
        val responseHeaders get() = synchronized(lock) { headers }

        // Null sends a follower to its own HTTP range when the response is stream-only.
        fun open(): Long? = synchronized(lock) {
            while (!ready && !closed) waitForChange()
            checkOpen()
            failure?.let { throw it }
            if (direct != null) return length
            if (file == null) return null
            if (position > length) throw DataSourceException(DataSourceException.POSITION_OUT_OF_RANGE)
            val count = if (request.length == C.LENGTH_UNSET.toLong()) length - position
                else minOf(request.length, length - position)
            end = position + count
            count
        }

        fun read(buffer: ByteArray, offset: Int, count: Int): Int {
            if (count == 0) return 0
            // Direct ownership is assigned once, before open() returns.
            direct?.let { return it.read(buffer, offset, count) }
            synchronized(lock) {
                checkOpen()
                if (position == end) return C.RESULT_END_OF_INPUT
                wanted = position + minOf(count.toLong(), end - position)
                try {
                    lock.notifyAll()
                    while (position >= available && failure == null && !closed) waitForChange()
                    checkOpen()
                    if (position >= available) throw checkNotNull(failure)
                    val n = (minOf(wanted, available) - position).toInt()
                    try {
                        val data = checkNotNull(file)
                        data.seek(position)
                        data.readFully(buffer, offset, n)
                    } catch (e: IOException) {
                        throw StorageFailure(e)
                    }
                    position += n
                    return n
                } finally {
                    wanted = 0
                }
            }
        }

        fun close() {
            val passthrough = synchronized(lock) {
                if (closed) return
                closed = true
                readers.remove(this)
                if (readers.isEmpty()) {
                    discardEditor()
                    closeFile()
                    withdraw()
                    worker?.interrupt()
                }
                lock.notifyAll()
                direct.also { direct = null }
            }
            passthrough?.close()
        }

        private fun checkOpen() {
            if (closed) throw InterruptedIOException("Original reader closed")
        }
    }

    internal class StorageFailure(cause: IOException) : IOException("Could not read retained audio", cause)

    private fun waitForChange() {
        try {
            lock.wait()
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            throw InterruptedIOException("Original reader interrupted")
        }
    }

    private fun produce() {
        var handedOff = false
        try {
            synchronized(lock) { if (readers.isEmpty()) return }
            val openedLength = upstream.open(spec)
            synchronized(lock) {
                if (readers.isEmpty()) return
                length = openedLength
                uri = upstream.uri
                headers = upstream.responseHeaders
                if (length in 1..disk.maxSize && isCompleteResponse(upstream, length)) {
                    try {
                        editor = disk.edit(key)
                        file = editor?.data?.toFile()?.let { RandomAccessFile(it, "rw") }
                        file?.setLength(0)
                    } catch (_: IOException) {
                        closeFile()
                        discardEditor()
                    }
                }
                if (file == null) {
                    // Preserve the already-open response, including unknown-length streams.
                    val owner = readers.firstOrNull { it.request.requestsWholeOriginal() }
                    owner?.direct = upstream
                    handedOff = owner != null
                    withdraw()
                }
                ready = true
                lock.notifyAll()
                if (file == null) return
            }
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val count = synchronized(lock) {
                    var demand = readers.maxOfOrNull { it.wanted } ?: return
                    while (demand <= available) {
                        waitForChange()
                        demand = readers.maxOfOrNull { it.wanted } ?: return
                    }
                    minOf(buffer.size.toLong(), demand - available).toInt()
                }
                val n = upstream.read(buffer, 0, count)
                if (n == C.RESULT_END_OF_INPUT) throw EOFException("Original stream ended before its declared length")
                if (n !in 1..count) throw IOException("Invalid Original stream read")
                synchronized(lock) {
                    if (readers.isEmpty()) return
                    try {
                        val data = checkNotNull(file)
                        data.seek(available)
                        data.write(buffer, 0, n)
                    } catch (e: IOException) {
                        throw StorageFailure(e)
                    }
                    available += n
                    if (available == length) {
                        publish()
                        lock.notifyAll()
                        return
                    }
                    lock.notifyAll()
                }
            }
        } catch (e: Exception) {
            synchronized(lock) {
                failure = e as? IOException ?: IOException("Could not read Original stream", e)
                discardEditor()
                withdraw()
                ready = true
                lock.notifyAll()
            }
        } finally {
            if (!handedOff) try { upstream.close() } catch (_: IOException) {}
        }
    }

    private fun publish() {
        val entry = checkNotNull(editor)
        try {
            DataOutputStream(entry.metadata.toFile().outputStream()).use { it.writeLong(length) }
            entry.commit()
            editor = null
        } catch (_: IOException) {
            // Existing readers still hold the complete file descriptor.
            discardEditor()
        }
        withdraw()
    }

    private fun withdraw() {
        retired = true
        retire(this)
    }

    private fun closeFile() {
        try { file?.close() } catch (_: IOException) {}
        file = null
    }

    private fun discardEditor() {
        try { editor?.abort() } catch (_: IOException) {}
        editor = null
    }

    private fun isCompleteResponse(network: HttpDataSource, length: Long): Boolean {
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
}
