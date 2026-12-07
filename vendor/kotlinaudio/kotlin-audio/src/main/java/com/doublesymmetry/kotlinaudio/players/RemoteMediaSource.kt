package com.doublesymmetry.kotlinaudio.players

import android.content.Context
import android.net.Uri
import com.google.android.exoplayer2.C
import com.google.android.exoplayer2.MediaItem
import com.google.android.exoplayer2.ext.okhttp.OkHttpDataSource
import com.google.android.exoplayer2.extractor.ExtractorsFactory
import com.google.android.exoplayer2.source.ProgressiveMediaSource
import com.google.android.exoplayer2.upstream.DataSource
import com.google.android.exoplayer2.upstream.HttpDataSource
import com.google.android.exoplayer2.upstream.DefaultLoadErrorHandlingPolicy
import com.google.android.exoplayer2.upstream.LoadErrorHandlingPolicy.LoadErrorInfo
import com.google.android.exoplayer2.upstream.ResolvingDataSource
import expo.modules.astraaudioroute.RemotePlaybackBridge
import expo.modules.astraaudioroute.RemotePlaybackFailure
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.InterruptedIOException

internal fun Throwable.remotePlaybackFailure() =
    generateSequence(this) { it.cause }.filterIsInstance<RemotePlaybackFailure>().firstOrNull()

internal object RemoteMediaSource {
    private val errorPolicy = object : DefaultLoadErrorHandlingPolicy() {
        override fun getRetryDelayMsFor(info: LoadErrorInfo): Long =
            if (info.exception.remotePlaybackFailure() != null) C.TIME_UNSET else super.getRetryDelayMsFor(info)
    }

    fun subsonicFactory(context: Context, http: HttpDataSource.Factory, extractors: ExtractorsFactory): ProgressiveMediaSource.Factory {
        val source = ResolvingDataSource.Factory(RetainedOriginalDataSource.factory(context, http)) { spec ->
            val target = RemotePlaybackBridge.prepare(spec.uri)
            spec.withUri(Uri.parse(target.url))
        }
        return ProgressiveMediaSource.Factory(source, extractors).setLoadErrorHandlingPolicy(errorPolicy)
    }

    private class Session(
        val credentials: RemotePlaybackBridge.Request,
        val refresh: (String) -> RemotePlaybackBridge.Request,
    ) {
        val origin = credentials.url.toHttpUrl()
        fun owns(url: HttpUrl) = url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port
    }

    private val http = OkHttpClient.Builder()
        .followSslRedirects(false)
        .addNetworkInterceptor { chain ->
            val request = chain.request()
            val session = checkNotNull(request.tag(Session::class.java))
            val builder = request.newBuilder().removeHeader("X-Emby-Token").removeHeader("X-Emby-Authorization")
            if (session.owns(request.url)) {
                builder.header("X-Emby-Token", session.credentials.token)
                builder.header("X-Emby-Authorization", session.credentials.authorization)
            }
            chain.proceed(builder.build())
        }
        .addInterceptor { chain ->
            val request = chain.request()
            val session = checkNotNull(request.tag(Session::class.java))
            var response = chain.proceed(request)
            if (response.code == 401 && session.owns(response.request.url)) {
                response.close()
                if (chain.call().isCanceled()) throw InterruptedIOException("Playback cancelled")
                val fresh = session.refresh(session.credentials.token)
                if (chain.call().isCanceled()) throw InterruptedIOException("Playback cancelled")
                // Replay the original request, including its Range, inside this load.
                response = chain.proceed(request.newBuilder().url(fresh.url)
                    .tag(Session::class.java, Session(fresh, session.refresh)).build())
            }
            when (response.code) {
                401, 403 -> {
                    response.close()
                    throw RemotePlaybackFailure("jellyfin", if (response.code == 401)
                        "Jellyfin rejected the sign-in. Reconnect this server in Sources."
                    else "Jellyfin denied playback. Check this account’s streaming permission.")
                }
                else -> response
            }
        }.build()

    internal fun jellyfinCall(
        request: Request,
        credentials: RemotePlaybackBridge.Request,
        refresh: (String) -> RemotePlaybackBridge.Request,
    ): Call = http.newCall(request.newBuilder().tag(Session::class.java, Session(credentials, refresh)).build())

    // ExoPlayer may reopen for duration discovery and seeks. Each data source owns its
    // request context while all sources share the HTTP connection pool.
    fun jellyfin(context: Context, item: MediaItem, identity: Uri, userAgent: String, extractors: ExtractorsFactory): ProgressiveMediaSource {
        val factory = DataSource.Factory {
            lateinit var target: RemotePlaybackBridge.Target
            val calls = Call.Factory { request ->
                val credentials = target.credentials ?: RemotePlaybackBridge.resolve(identity, null)
                jellyfinCall(request, credentials) { rejected -> RemotePlaybackBridge.resolve(identity, rejected) }
            }
            val upstream = OkHttpDataSource.Factory(calls).setUserAgent(userAgent)
            val source = if (item.localConfiguration?.customCacheKey != null) RetainedOriginalDataSource(context, upstream) else upstream.createDataSource()
            ResolvingDataSource(source) { spec ->
                // Even a disk hit must still belong to the queued account generation.
                target = RemotePlaybackBridge.prepare(identity)
                spec.withUri(Uri.parse(target.url)).withAdditionalHeaders(mapOf("Accept-Encoding" to "identity"))
            }
        }
        return ProgressiveMediaSource.Factory(factory, extractors)
            .setLoadErrorHandlingPolicy(errorPolicy)
            .createMediaSource(item)
    }
}
