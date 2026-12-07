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

class RemotePlaybackFailure(val provider: String, message: String) : IOException(message)

// Only ExoPlayer's loader and HTTP threads wait here. JS owns the account registry and Keystore.
object RemotePlaybackBridge {
  class Request(val url: String, val token: String, val authorization: String)
  class Target(val url: String, val credentials: Request?)
  private val pending = ConcurrentHashMap<String, CompletableFuture<Target>>()
  @Volatile var notifyRequest: ((Map<String, Any?>) -> Unit)? = null

  fun prepare(identity: Uri): Target = lookup(identity, null, allowSignIn = false)

  fun resolve(identity: Uri, rejectedToken: String?): Request =
    lookup(identity, rejectedToken, allowSignIn = true).credentials
      ?: throw RemotePlaybackFailure("jellyfin", "Reconnect to Jellyfin in Sources.")

  private fun lookup(identity: Uri, rejectedToken: String?, allowSignIn: Boolean): Target {
    val provider = identity.scheme
    require(provider == "jellyfin" || provider == "subsonic")
    val label = if (provider == "jellyfin") "Jellyfin" else "Subsonic"
    val source = identity.host?.toIntOrNull()
    val generation = identity.getQueryParameter("generation")?.toLongOrNull()
    val segments = identity.pathSegments
    if (source == null || generation == null || segments.size != 2 || segments[0] != "track") {
      throw RemotePlaybackFailure(provider, "$label source unavailable. Reconnect it in Sources.")
    }
    val id = UUID.randomUUID().toString()
    val result = CompletableFuture<Target>()
    pending[id] = result
    try {
      val notify = notifyRequest ?: throw RemotePlaybackFailure(provider, "Open Astra to reconnect to $label.")
      notify(mapOf("id" to id, "provider" to provider, "sourceId" to source, "generation" to generation.toDouble(),
        "trackId" to segments[1], "rejectedToken" to rejectedToken, "allowSignIn" to allowSignIn))
      return result.get(20, TimeUnit.SECONDS)
    } catch (e: InterruptedException) {
      Thread.currentThread().interrupt()
      throw InterruptedIOException("Playback cancelled")
    } catch (e: TimeoutException) {
      throw RemotePlaybackFailure(provider, "$label did not respond. Check the connection and try again.")
    } catch (e: ExecutionException) {
      throw RemotePlaybackFailure(provider, e.cause?.message ?: "$label request failed.")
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
      result.completeExceptionally(IOException(error ?: "Reconnect this server in Sources."))
    }
  }

  fun disconnect() {
    notifyRequest = null
    pending.values.forEach { it.completeExceptionally(IOException("Open Astra to reconnect this server.")) }
  }
}
