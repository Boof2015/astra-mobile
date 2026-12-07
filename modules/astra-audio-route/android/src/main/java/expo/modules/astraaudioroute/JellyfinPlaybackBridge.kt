package expo.modules.astraaudioroute

import android.net.Uri
import java.io.IOException
import java.io.InterruptedIOException
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

class JellyfinPlaybackFailure(message: String) : IOException(message)

// Only ExoPlayer's loader and HTTP threads wait here. JS owns the account registry and Keystore.
object JellyfinPlaybackBridge {
  class Request(val url: String, val token: String, val authorization: String)
  class Target(val url: String, val credentials: Request?)
  private val pending = ConcurrentHashMap<String, CompletableFuture<Target>>()
  @Volatile var notifyRequest: ((Map<String, Any?>) -> Unit)? = null

  fun prepare(identity: Uri): Target = lookup(identity, null, allowSignIn = false)

  fun resolve(identity: Uri, rejectedToken: String?): Request =
    lookup(identity, rejectedToken, allowSignIn = true).credentials
      ?: throw JellyfinPlaybackFailure("Reconnect to Jellyfin in Sources.")

  private fun lookup(identity: Uri, rejectedToken: String?, allowSignIn: Boolean): Target {
    val source = identity.host?.toIntOrNull()
    val generation = identity.getQueryParameter("generation")?.toLongOrNull()
    val segments = identity.pathSegments
    if (source == null || generation == null || segments.size != 2 || segments[0] != "track") {
      throw JellyfinPlaybackFailure("Jellyfin source unavailable. Reconnect it in Sources.")
    }
    val id = UUID.randomUUID().toString()
    val result = CompletableFuture<Target>()
    pending[id] = result
    try {
      val notify = notifyRequest ?: throw JellyfinPlaybackFailure("Open Astra to reconnect to Jellyfin.")
      notify(mapOf("id" to id, "sourceId" to source, "generation" to generation.toDouble(),
        "trackId" to segments[1], "rejectedToken" to rejectedToken, "allowSignIn" to allowSignIn))
      return result.get(20, TimeUnit.SECONDS)
    } catch (e: InterruptedException) {
      Thread.currentThread().interrupt()
      throw InterruptedIOException("Playback cancelled")
    } catch (e: TimeoutException) {
      throw JellyfinPlaybackFailure("Jellyfin did not respond. Check the connection and try again.")
    } catch (e: ExecutionException) {
      throw e.cause as? IOException ?: IOException("Jellyfin request failed", e.cause)
    } finally {
      pending.remove(id)
    }
  }

  fun finish(id: String, url: String?, token: String?, authorization: String?, error: String?) {
    val result = pending[id] ?: return
    if (url != null && error == null) {
      val credentials = if (token != null && authorization != null) Request(url, token, authorization) else null
      result.complete(Target(url, credentials))
    } else {
      result.completeExceptionally(JellyfinPlaybackFailure(error ?: "Reconnect to Jellyfin in Sources."))
    }
  }

  fun disconnect() {
    notifyRequest = null
    pending.values.forEach { it.completeExceptionally(JellyfinPlaybackFailure("Open Astra to reconnect to Jellyfin.")) }
  }
}
