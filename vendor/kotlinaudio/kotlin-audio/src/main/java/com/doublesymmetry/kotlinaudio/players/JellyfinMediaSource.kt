package com.doublesymmetry.kotlinaudio.players

import android.content.Context
import android.net.Uri
import com.google.android.exoplayer2.C
import com.google.android.exoplayer2.MediaItem
import com.google.android.exoplayer2.ext.okhttp.OkHttpDataSource
import com.google.android.exoplayer2.extractor.ExtractorsFactory
import com.google.android.exoplayer2.source.ProgressiveMediaSource
import com.google.android.exoplayer2.upstream.DataSource
import com.google.android.exoplayer2.upstream.DefaultLoadErrorHandlingPolicy
import com.google.android.exoplayer2.upstream.LoadErrorHandlingPolicy.LoadErrorInfo
import com.google.android.exoplayer2.upstream.ResolvingDataSource
import expo.modules.astraaudioroute.JellyfinPlaybackBridge
import expo.modules.astraaudioroute.JellyfinPlaybackFailure
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.InterruptedIOException

internal fun Throwable.jellyfinFailure() =
    generateSequence(this) { it.cause }.filterIsInstance<JellyfinPlaybackFailure>().firstOrNull()

internal object JellyfinMediaSource {
    private class Session(
        val credentials: JellyfinPlaybackBridge.Request,
        val refresh: (String) -> JellyfinPlaybackBridge.Request,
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
                    throw JellyfinPlaybackFailure(if (response.code == 401)
                        "Jellyfin rejected the sign-in. Reconnect this server in Sources."
                    else "Jellyfin denied playback. Check this account’s streaming permission.")
                }
                else -> response
            }
        }.build()

    internal fun openCall(
        request: Request,
        credentials: JellyfinPlaybackBridge.Request,
        refresh: (String) -> JellyfinPlaybackBridge.Request,
    ): Call = http.newCall(request.newBuilder().tag(Session::class.java, Session(credentials, refresh)).build())

    // ExoPlayer may reopen for duration discovery and seeks. Each data source owns its
    // request context while all sources share the HTTP connection pool.
    fun create(context: Context, item: MediaItem, identity: Uri, userAgent: String, extractors: ExtractorsFactory): ProgressiveMediaSource {
        val factory = DataSource.Factory {
            lateinit var target: JellyfinPlaybackBridge.Target
            val calls = Call.Factory { request ->
                val credentials = target.credentials ?: JellyfinPlaybackBridge.resolve(identity, null)
                openCall(request, credentials) { rejected -> JellyfinPlaybackBridge.resolve(identity, rejected) }
            }
            val upstream = OkHttpDataSource.Factory(calls).setUserAgent(userAgent).createDataSource()
            val source = if (item.localConfiguration?.customCacheKey != null) RetainedOriginalDataSource(context, upstream) else upstream
            ResolvingDataSource(source) { spec ->
                // Even a disk hit must still belong to the queued account generation.
                target = JellyfinPlaybackBridge.prepare(identity)
                spec.withUri(Uri.parse(target.url)).withAdditionalHeaders(mapOf("Accept-Encoding" to "identity"))
            }
        }
        return ProgressiveMediaSource.Factory(factory, extractors)
            .setLoadErrorHandlingPolicy(object : DefaultLoadErrorHandlingPolicy() {
                override fun getRetryDelayMsFor(info: LoadErrorInfo): Long =
                    if (info.exception.jellyfinFailure() != null) C.TIME_UNSET else super.getRetryDelayMsFor(info)
            })
            .createMediaSource(item)
    }
}
