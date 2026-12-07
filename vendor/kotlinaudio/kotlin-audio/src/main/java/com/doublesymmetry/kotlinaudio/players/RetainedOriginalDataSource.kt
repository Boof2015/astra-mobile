package com.doublesymmetry.kotlinaudio.players

import android.content.Context
import android.net.Uri
import coil.disk.DiskCache
import com.google.android.exoplayer2.upstream.DataSource
import com.google.android.exoplayer2.upstream.DataSpec
import com.google.android.exoplayer2.upstream.FileDataSource
import com.google.android.exoplayer2.upstream.HttpDataSource
import com.google.android.exoplayer2.upstream.TransferListener
import java.io.DataInputStream
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

internal class RetainedOriginalDataSource(
    private val store: () -> DiskCache,
    private val createHttp: () -> HttpDataSource,
) : DataSource {
    constructor(context: Context, http: HttpDataSource.Factory) : this({ cache(context.applicationContext) }, http::createDataSource)

    companion object {
        private var sharedCache: DiskCache? = null
        private val transfers = ConcurrentHashMap<Pair<DiskCache, String>, SharedOriginalTransfer>()

        @Synchronized private fun cache(context: Context): DiskCache = sharedCache ?: DiskCache.Builder()
            .directory(File(context.cacheDir, "retained-originals"))
            .build().also { sharedCache = it }

        fun factory(context: Context, http: HttpDataSource.Factory) =
            DataSource.Factory { RetainedOriginalDataSource(context, http) }
    }

    private val listeners = mutableListOf<TransferListener>()
    private var direct: DataSource? = null
    private var snapshot: DiskCache.Snapshot? = null
    @Volatile private var reader: SharedOriginalTransfer.Reader? = null

    override fun addTransferListener(listener: TransferListener) {
        if (listener !in listeners) listeners.add(listener)
    }

    private fun newHttp() = createHttp().also { source -> listeners.forEach(source::addTransferListener) }

    override fun getUri(): Uri? = reader?.resolvedUri ?: direct?.uri
    override fun getResponseHeaders() = reader?.responseHeaders ?: direct?.responseHeaders.orEmpty()

    override fun open(spec: DataSpec): Long {
        val key = spec.key
        if (key == null || spec.httpMethod != DataSpec.HTTP_METHOD_GET) return openDirect(spec)
        val disk = try { store() } catch (_: IOException) { return openDirect(spec) }
        val id = disk to key
        // Elect one opener even while headers are outstanding. Never hold the registry
        // lock while connecting, reading HTTP, or waiting for another reader.
        val lease = synchronized(transfers) {
            val existing = transfers[id]?.attach(spec)
            if (existing != null) existing else {
                openSnapshot(disk, key, spec)?.let { return it }
                if (!spec.requestsWholeOriginal()) null else {
                    val transfer = SharedOriginalTransfer(disk, key, spec, newHttp()) { transfers.remove(id, it) }
                    transfers[id] = transfer
                    checkNotNull(transfer.attach(spec)).also { transfer.start() }
                }
            }
        } ?: return openDirect(spec)
        reader = lease
        try {
            lease.open()?.let { return it }
        } catch (_: SharedOriginalTransfer.StorageFailure) {
            // A write failed while this reader was waiting for headers.
        } catch (e: IOException) {
            lease.close()
            throw e
        }
        lease.close()
        reader = null
        return openDirect(spec)
    }

    private fun openDirect(spec: DataSpec): Long {
        val http = newHttp()
        direct = http
        return http.open(spec)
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
                val local = FileDataSource()
                listeners.forEach(local::addTransferListener)
                direct = local
                return local.open(spec.withUri(Uri.fromFile(data)))
            }
        } catch (_: IOException) {
            try { direct?.close() } catch (_: IOException) {}
            direct = null
        }
        releaseSnapshot()
        return null
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        val lease = reader ?: return checkNotNull(direct).read(buffer, offset, length)
        try {
            return lease.read(buffer, offset, length)
        } catch (_: SharedOriginalTransfer.StorageFailure) {
            // Caching is optional. Resume this reader at its own first undelivered byte.
            lease.close()
            reader = null
            openDirect(lease.request.subrange(lease.position - lease.request.position))
            return checkNotNull(direct).read(buffer, offset, length)
        }
    }

    private fun releaseSnapshot() {
        try { snapshot?.close() } catch (_: IOException) {}
        snapshot = null
    }

    override fun close() {
        try {
            reader?.close()
            direct?.close()
        } finally {
            reader = null
            direct = null
            releaseSnapshot()
        }
    }
}
